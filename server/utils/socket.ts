import { WebSocket } from "ws";
import { randomBytes, timingSafeEqual } from "node:crypto";
import type {
  AnswerMessage, IceCandidateMessage, JoinRoomMessage, LeaveRoomMessage,
  OfferMessage, Room, UserJoinedMessage, UserLeftMessage, WebSocketMessage,
} from "@window/shared";
import { ExtendedWebSocket, MAX_USERS_PER_ROOM } from "./constants";
import { MemoryStore, type StateStore } from "./store";

const MAX_KNOWN_IDENTITIES = 100_000;

export class SocketService {
  private userSockets = new Map<string, ExtendedWebSocket>();
  private queue: Promise<void> = Promise.resolve();
  constructor(private store: StateStore = new MemoryStore()) {}

  private enqueue(action: () => Promise<void>): Promise<void> {
    const next = this.queue.then(action);
    this.queue = next.catch((error) => { console.error("Signaling storage error:", error); });
    return next;
  }
  async drain(): Promise<void> { await this.queue; }

  handleMessage(ws: ExtendedWebSocket, raw: WebSocketMessage): Promise<void> {
    return this.enqueue(async () => {
      try {
      if (!raw || typeof raw !== "object" || typeof raw.type !== "string")
        throw new Error("Invalid message");
      const message = raw as WebSocketMessage;
      switch (message.type) {
        case "join-room":
          await this.joinRoom(ws, message);
          break;
        case "leave-room":
          await this.handleLeaveRoom(ws, message);
          break;
        case "offer":
          await this.routePeerMessage(ws, message, message.toUserId);
          break;
        case "answer":
          await this.routePeerMessage(ws, message, message.toUserId);
          break;
        case "ice-candidate":
          await this.routePeerMessage(ws, message, message.toUserId);
          break;
        default:
          throw new Error("Unsupported message type");
      }
    } catch (error) {
      this.send(ws, {
        type: "error",
        message: error instanceof Error ? error.message : "Invalid request",
      });
    }
    });
  }

  cleanupSocket(ws: ExtendedWebSocket): Promise<void> {
    return this.enqueue(() => this.removeUser(ws));
  }

  private send(ws: ExtendedWebSocket | undefined, message: WebSocketMessage) {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
  }

  private async joinRoom(ws: ExtendedWebSocket, message: JoinRoomMessage) {
    if (
      typeof message.roomId !== "string" ||
      !message.roomId ||
      message.roomId.length > 128 ||
      typeof message.userId !== "string" ||
      !message.userId ||
      message.userId.length > 128 ||
      typeof message.userName !== "string" ||
      !message.userName ||
      message.userName.length > 64
    )
      throw new Error("Invalid room identity");
    if (ws.roomId && ws.userId) await this.removeUser(ws);
    const existingSocket = this.userSockets.get(message.userId);
    if (existingSocket && existingSocket !== ws)
      throw new Error("This peer identity is already active");
    const room = (await this.store.getRoom(message.roomId)) ?? {
      id: message.roomId,
      users: [],
    };
    if (room.users.some((user) => user.id === message.userId))
      throw new Error("User is already in this room");
    if (room.users.length >= MAX_USERS_PER_ROOM) {
      this.send(ws, { type: "room-full", roomId: message.roomId });
      return;
    }
    let identityToken = await this.store.getIdentity(message.userId);
    if (identityToken) {
      const suppliedToken = Buffer.from(message.identityToken ?? "", "hex");
      if (
        suppliedToken.length !== identityToken.length ||
        !timingSafeEqual(suppliedToken, identityToken)
      )
        throw new Error("Peer identity proof is missing or invalid");
    } else {
      if (await this.store.identityCount() >= MAX_KNOWN_IDENTITIES)
        throw new Error("Room identity capacity is temporarily full");
      identityToken = randomBytes(32);
      await this.store.setIdentity(message.userId, identityToken);
    }
    room.users.push({ id: message.userId, name: message.userName });
    await this.store.setRoom(room);
    ws.userId = message.userId;
    ws.userName = message.userName;
    ws.roomId = message.roomId;
    this.userSockets.set(message.userId, ws);
    this.send(ws, {
      type: "identity-accepted",
      userId: message.userId,
      identityToken: identityToken.toString("hex"),
    });
    await this.broadcast(
      message.roomId,
      {
        type: "user-joined",
        roomId: message.roomId,
        userId: message.userId,
        userName: message.userName,
      },
      message.userId,
    );
  }

  private async routePeerMessage(
    ws: ExtendedWebSocket,
    message: OfferMessage | AnswerMessage | IceCandidateMessage,
    toUserId: string,
  ) {
    if (
      !(await this.isMember(ws)) ||
      message.roomId !== ws.roomId ||
      message.fromUserId !== ws.userId
    )
      throw new Error("Invalid peer signaling identity");
    const room = await this.store.getRoom(ws.roomId!);
    if (!room?.users.some((user) => user.id === toUserId))
      throw new Error("Target peer is not in this room");
    const target = this.userSockets.get(toUserId);
    if (target?.roomId !== ws.roomId)
      throw new Error("Target peer is unavailable");
    this.send(target, message);
  }

  private async removeUser(ws: ExtendedWebSocket) {
    const userId = ws.userId;
    const roomId = ws.roomId;
    if (!userId || !roomId) return;
    if (this.userSockets.get(userId) === ws) this.userSockets.delete(userId);
    const room = await this.store.getRoom(roomId);
    if (room) {
      room.users = room.users.filter((user) => user.id !== userId);
      if (room.users.length) await this.store.setRoom(room);
      else await this.store.deleteRoom(roomId);
      await this.broadcast(roomId, { type: "user-left", roomId, userId }, userId);
    }
    ws.userId = undefined;
    ws.userName = undefined;
    ws.roomId = undefined;
  }

  private async handleLeaveRoom(ws: ExtendedWebSocket, _message: LeaveRoomMessage) {
    await this.removeUser(ws);
  }
  private async isMember(ws: ExtendedWebSocket) {
    return (
      !!ws.roomId &&
      !!ws.userId &&
      this.userSockets.get(ws.userId) === ws &&
      (await this.store.getRoom(ws.roomId))?.users.some((user) => user.id === ws.userId)
    );
  }

  private async broadcast(
    roomId: string,
    message: UserJoinedMessage | UserLeftMessage,
    exceptId: string,
  ) {
    for (const user of (await this.store.getRoom(roomId))?.users ?? [])
      if (user.id !== exceptId)
        this.send(this.userSockets.get(user.id), message);
  }
}
