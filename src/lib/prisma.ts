import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';

export type ExtendedPrismaClient = PrismaClient & {
  profile: PrismaClient['user'];
  notification: PrismaClient['notification'];
  zone: PrismaClient['organization'];
};

function createPrismaClient(): PrismaClient {
  const connectionString = process.env.DATABASE_URL || process.env.DATABASE_DIRECT_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL environment variable is required');
  }
  const pool = new pg.Pool({
    connectionString,
    ssl: { rejectUnauthorized: false },
    max: 50,                          // increased from 20 — handles 1000+ concurrent users
    idleTimeoutMillis: 30000,         // release idle connections faster
    connectionTimeoutMillis: 10000,   // fail fast instead of queuing for 25s
    keepAlive: true,
    keepAliveInitialDelayMillis: 10000,
    allowExitOnIdle: false,
  });

  pool.on('error', (err) => {
    console.warn('[pg-pool] Connection error:', err?.message || err);
  });

  const adapter = new PrismaPg(pool);
  return new PrismaClient({
    adapter,
    log: process.env.NODE_ENV === 'development' ? ['error', 'warn'] : ['error'],
  } as any);
}

// Lazy singleton — defers pg.Pool + PrismaClient initialization until first DB access
// so pure unit tests importing routes/serializers/helpers don't fail without DATABASE_URL.
const globalForPrisma = globalThis as unknown as { prismaClient?: PrismaClient };

function getPrismaClient(): PrismaClient {
  if (!globalForPrisma.prismaClient) {
    globalForPrisma.prismaClient = createPrismaClient();
  }
  return globalForPrisma.prismaClient;
}

export const prisma: ExtendedPrismaClient = new Proxy({} as ExtendedPrismaClient, {
  get(_target, prop) {
    if (prop === 'then' || prop === '__esModule') return undefined;
    if (prop === Symbol.toStringTag) return 'PrismaClient';
    const client = getPrismaClient();
    if (prop === 'profile') return (client as any).user;
    if (prop === 'zone') return (client as any).organization;
    const value = Reflect.get(client, prop, client);
    return typeof value === 'function' ? value.bind(client) : value;
  },
});

export default prisma;
