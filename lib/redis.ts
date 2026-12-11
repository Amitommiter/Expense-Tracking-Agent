import "dotenv/config";
import { Redis } from "@upstash/redis";

export const hasUpstashEnv = Boolean(
  (process.env.UPSTASH_REDIS_REST_URL &&
    process.env.UPSTASH_REDIS_REST_TOKEN) ||
    (process.env.KV_REST_API_URL && process.env.KV_REST_API_TOKEN)
);

export const redis = hasUpstashEnv ? Redis.fromEnv() : null;
