import { randomUUID } from "node:crypto";
import { createClient } from "redis";
import type { Room } from "@window/shared";

export interface StateStore {
  getRoom(id: string): Promise<Room | undefined>;
  setRoom(room: Room): Promise<void>;
  deleteRoom(id: string): Promise<void>;
  getIdentity(id: string): Promise<Buffer | undefined>;
  setIdentity(id: string, token: Buffer): Promise<void>;
  identityCount(): Promise<number>;
  close(): Promise<void>;
}

export class MemoryStore implements StateStore {
  private rooms = new Map<string, Room>();
  private identities = new Map<string, Buffer>();
  async getRoom(id: string) { return this.rooms.get(id); }
  async setRoom(room: Room) { this.rooms.set(room.id, room); }
  async deleteRoom(id: string) { this.rooms.delete(id); }
  async getIdentity(id: string) { return this.identities.get(id); }
  async setIdentity(id: string, token: Buffer) { this.identities.set(id, token); }
  async identityCount() { return this.identities.size; }
  async close() {}
}

export async function createRedisStore(url: string): Promise<StateStore> {
  const client = createClient({ url, socket: { reconnectStrategy: false } });
  client.on("error", (error) => console.error("Redis error:", error.message));
  await client.connect();
  // Membership is scoped to this process because sockets cannot survive a restart.
  // Expiry removes orphaned records after an ungraceful shutdown.
  const prefix = `window:session:${randomUUID()}:room:`;
  const roomKey = (id: string) => prefix + Buffer.from(id).toString("base64url");
  const identities = "window:identities";
  const ttl = 7 * 24 * 60 * 60;
  const activeRooms = new Set<string>();
  const refresh = setInterval(() => {
    for (const key of activeRooms) {
      void client.expire(key, ttl).catch((error) => console.error("Redis room refresh failed:", error));
    }
  }, 60 * 60 * 1000);
  refresh.unref();
  return {
    async getRoom(id) {
      const key = roomKey(id);
      const value = await client.getEx(key, { type: "EX", value: ttl });
      return value ? JSON.parse(value) as Room : undefined;
    },
    async setRoom(room) {
      const key = roomKey(room.id);
      await client.set(key, JSON.stringify(room), { expiration: { type: "EX", value: ttl } });
      activeRooms.add(key);
    },
    async deleteRoom(id) { const key = roomKey(id); await client.del(key); activeRooms.delete(key); },
    async getIdentity(id) {
      const value = await client.hGet(identities, id);
      return value ? Buffer.from(value, "hex") : undefined;
    },
    async setIdentity(id, token) { await client.hSet(identities, id, token.toString("hex")); },
    async identityCount() { return client.hLen(identities); },
    async close() { clearInterval(refresh); await client.quit(); },
  };
}
