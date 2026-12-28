-- Optional operator-entered WireGuard VPN IP for a node. It is never
-- generated automatically; blank means the node has no VPN IP configured.
ALTER TABLE node_installations ADD COLUMN IF NOT EXISTS vpn_ip TEXT;
