import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Pool, PoolConfig } from 'pg';

export interface PrismaDatabaseOptions {
  connectionString: string;
  maxPoolSize?: number;
}

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly pool: Pool;
  private poolEnded = false;

  constructor(options?: PrismaDatabaseOptions) {
    const connectionString =
      options?.connectionString ??
      process.env.DATABASE_URL ??
      'postgresql://mis_app:CHANGE_ME_APP_LOCAL_DEV@localhost:5432/music_intelligence_studio?schema=public';

    const poolConfig: PoolConfig = {
      connectionString,
      max: options?.maxPoolSize ?? 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
    };

    const pool = new Pool(poolConfig);
    const adapter = new PrismaPg(pool);

    super({ adapter });
    this.pool = pool;
  }

  async onModuleInit(): Promise<void> {
    await this.$connect();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.poolEnded) return;
    this.poolEnded = true;
    await this.$disconnect();
    await this.pool.end();
  }
}
