import { describe, expect, it } from 'vitest';
import { buildDatabaseConfig } from '../../server/database-config';

describe('buildDatabaseConfig', () => {
  it('requires a dedicated staging URL instead of falling back to production', () => {
    expect(() => buildDatabaseConfig({
      APP_ENV: 'staging',
      DATABASE_URL: 'postgresql://app:secret@db.example:5432/gydschain',
    })).toThrow('refusing to fall back to DATABASE_URL');
  });

  it('uses the staging URL and ignores DB_NAME in staging mode', () => {
    const config = buildDatabaseConfig({
      APP_ENV: 'staging',
      DATABASE_URL: 'postgresql://app:secret@db.example:5432/gydschain',
      STAGING_DATABASE_URL: 'postgresql://stage:secret@db.example:5432/gydschain_staging?sslmode=disable',
      DB_NAME: 'gydschain',
    });

    expect(config.connectionString).toBe('postgresql://stage:secret@db.example:5432/gydschain_staging');
    expect(config.ssl).toBeUndefined();
  });

  it('rejects the production database even when it is supplied as the staging URL', () => {
    expect(() => buildDatabaseConfig({
      APP_ENV: 'staging',
      DATABASE_URL: 'postgresql://app:secret@db.example:5432/gydschain_staging',
      STAGING_DATABASE_URL: 'postgresql://stage:other-secret@db.example:5432/gydschain_staging',
    })).toThrow('must not point to the production database');
  });

  it('requires a staging database name unless the Supabase project identity is explicit', () => {
    expect(() => buildDatabaseConfig({
      APP_ENV: 'staging',
      STAGING_DATABASE_URL: 'postgresql://stage:secret@db.example:5432/gydschain',
    })).toThrow('whose name includes staging or identifies a Supabase project');
  });

  it('accepts a dedicated Supabase pooler project using its project-specific username', () => {
    const config = buildDatabaseConfig({
      APP_ENV: 'staging',
      DATABASE_URL: 'postgresql://postgres.prodprojectref123456@aws-2-us-east-1.pooler.supabase.com:6543/postgres',
      STAGING_DATABASE_URL: 'postgresql://postgres.stageprojectref12345@aws-2-us-east-1.pooler.supabase.com:6543/postgres',
    });

    expect(config.connectionString).toBe('postgresql://postgres.stageprojectref12345@aws-2-us-east-1.pooler.supabase.com:6543/postgres');
  });

  it('rejects a Supabase staging URL that resolves to the production project', () => {
    expect(() => buildDatabaseConfig({
      APP_ENV: 'staging',
      DATABASE_URL: 'postgresql://postgres@db.stageprojectref12345.supabase.co:5432/postgres',
      STAGING_DATABASE_URL: 'postgresql://postgres.stageprojectref12345@aws-2-us-east-1.pooler.supabase.com:6543/postgres',
    })).toThrow('must not point to the production database');
  });

  it('retains the existing production URL and DB_NAME behavior', () => {
    const config = buildDatabaseConfig({
      DATABASE_URL: 'postgresql://app:secret@localhost:5432/gydschain?sslmode=disable',
      DB_NAME: 'gydschain_prod',
    });

    expect(config.connectionString).toBe('postgresql://app:secret@localhost:5432/gydschain_prod');
    expect(config.ssl).toBeUndefined();
  });
});
