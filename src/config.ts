import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  DATABASE_URL: z
    .string()
    .min(1)
    .default('postgres://postgres:postgres@localhost:5432/tomato_live'),
  REDIS_URL: z.string().min(1).default('redis://localhost:6379'),

  JWT_SECRET: z.string().min(16).default('dev_jwt_secret_change_me_in_production_32chars_min'),
  JWT_EXPIRES_IN: z.string().default('24h'),

  PAYMENT_WEBHOOK_SECRET: z.string().min(1).default('whsec_aiopen_r2_test'),
  PAYMENT_WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().positive().default(300),

  ENABLE_EVAL_HOOKS: z
    .string()
    .default('true')
    .transform((v) => v.toLowerCase() === 'true' || v === '1'),

  DISPATCH_OFFER_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(30),
  DISPATCH_RADIUS_STEPS_KM: z
    .string()
    .default('2,5,10,20')
    .transform((v) =>
      v
        .split(',')
        .map((n) => Number(n.trim()))
        .filter((n) => Number.isFinite(n) && n > 0),
    ),
  DISPATCH_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(250),
  DISPATCH_BATCH_MAX_PICKUP_KM: z.coerce.number().positive().default(1.5),
  DISPATCH_BATCH_MAX_DETOUR_RATIO: z.coerce.number().positive().default(0.35),
  RIDER_OFFLINE_AFTER_SECONDS: z.coerce.number().int().positive().default(60),
  DEFAULT_CITY_SPEED_KMPH: z.coerce.number().positive().default(24),

  RATE_LIMIT_ENABLED: z
    .string()
    .default('true')
    .transform((v) => v.toLowerCase() === 'true' || v === '1'),
  RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().positive().default(60),
  RATE_LIMIT_DEFAULT_MAX: z.coerce.number().int().positive().default(600),
  RATE_LIMIT_LOCATION_MAX: z.coerce.number().int().positive().default(1200),
  RATE_LIMIT_EVAL_MAX: z.coerce.number().int().positive().default(120),

  AI_PROVIDER: z.enum(['auto', 'gemini', 'openai', 'deterministic']).default('auto'),
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_MODEL: z.string().default('gemini-2.0-flash'),
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_MODEL: z.string().default('gpt-4o-mini'),
});

export type AppConfig = z.infer<typeof envSchema>;

export function loadConfig(): AppConfig {
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const formatted = parsed.error.issues
      .map((i) => `${i.path.join('.')}: ${i.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${formatted}`);
  }
  if (parsed.data.DISPATCH_RADIUS_STEPS_KM.length === 0) {
    parsed.data.DISPATCH_RADIUS_STEPS_KM = [2, 5, 10, 20];
  }
  return parsed.data;
}

export const config: AppConfig = loadConfig();
