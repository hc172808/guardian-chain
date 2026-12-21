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

  it('requires a staging database name', () => {
    expect(() => buildDatabaseConfig({
      APP_ENV: 'staging',
      STAGING_DATABASE_URL: 'postgresql://stage:secret@db.example:5432/gydschain',
    })).toThrow('whose name includes staging');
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
