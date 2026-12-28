-- Store the full JSON-RPC endpoint (http/https, custom port, optional path)
-- so HTTPS reverse-proxied nodes and non-default ports can be monitored.
ALTER TABLE node_installations ADD COLUMN IF NOT EXISTS rpc_url TEXT;
