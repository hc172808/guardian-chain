type RuntimeEnvironment = Record<string, string | undefined>;

function getDatabaseIdentity(raw: string, variableName: string) {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${variableName} must be a valid PostgreSQL connection URL`);
  }

  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname) {
    throw new Error(`${variableName} must be a PostgreSQL URL with a host`);
  }

  const database = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
  if (!database) throw new Error(`${variableName} must include a database name`);

  return {
    database,
    identity: `${url.hostname.toLowerCase()}:${url.port || '5432'}/${database}`,
  };
}

export function buildDatabaseConfig(env: RuntimeEnvironment = process.env) {
  const isStaging = env.APP_ENV?.trim().toLowerCase() === 'staging';
  const raw = isStaging
    ? env.STAGING_DATABASE_URL?.trim() ?? ''
    : env.DATABASE_URL ?? '';

  if (isStaging) {
    if (!raw) {
      throw new Error(
        'APP_ENV=staging requires STAGING_DATABASE_URL; refusing to fall back to DATABASE_URL',
      );
    }

    const stagingDatabase = getDatabaseIdentity(raw, 'STAGING_DATABASE_URL');
    if (!/(^|[_-])staging($|[_-])/i.test(stagingDatabase.database)) {
      throw new Error('STAGING_DATABASE_URL must target a database whose name includes staging');
    }

    const productionUrl = env.DATABASE_URL?.trim();
    if (productionUrl) {
      const productionDatabase = getDatabaseIdentity(productionUrl, 'DATABASE_URL');
      if (stagingDatabase.identity === productionDatabase.identity) {
        throw new Error('STAGING_DATABASE_URL must not point to the production database');
      }
    }
  }

  let connectionString = raw;
  let wantsSsl = env.DB_SSL !== 'false';
  try {
    const url = new URL(raw);
    const sslMode = url.searchParams.get('sslmode');
    if (sslMode === 'disable') wantsSsl = false;
    url.searchParams.delete('sslmode');

    const isReplitManagedDatabase = Boolean(env.REPL_ID && env.PGDATABASE);
    if (!isStaging && env.DB_NAME && !isReplitManagedDatabase) {
      url.pathname = `/${env.DB_NAME}`;
    }
    if (['localhost', '127.0.0.1'].includes(url.hostname) && !sslMode) {
      wantsSsl = false;
    }
    connectionString = url.toString();
  } catch {
    if (isStaging) {
      throw new Error('STAGING_DATABASE_URL must be a valid PostgreSQL connection URL');
    }
  }

  const ssl = wantsSsl
    ? { rejectUnauthorized: env.DB_SSL_STRICT === 'true' }
    : undefined;

  return { connectionString, ssl };
}
