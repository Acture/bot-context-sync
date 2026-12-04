# v0.0.3 — Optional priority failover for Slack automations

Failover is off by default. Existing context synchronization continues unchanged until explicitly enabled.

- Coordinate local Slack message automations through an ordered host list, direct peer probes and fresh Git heartbeats. Reachable higher-priority peers restore standby; fresh or uncertain public heartbeats suppress takeover during partitions.
- Control only explicitly prefixed local bot automations with Slack message events and no scheduled or one-shot trigger. Publish the local heartbeat successfully before enabling automations, and roll back failed enable acknowledgements.
- Persist enable intentions and cleanup obligations in local plugin storage. Disablement, unloading and restart recover outstanding operations with bounded retries, including when failover is now off.
- Strictly exclude ant and pull-only nodes from failover probes, Git operations and automation edits. Ordinary pull-only context synchronization remains available; unresolved recovery obligations stay visible.
- Separate desired roles from confirmed local activation in the panel, status bar and read-only `get_active_leader` MCP tool. Validate snapshot freshness, schema, host identity and current launch configuration before reporting a confirmed leader.
- Preserve acknowledged heartbeat publication when Windows cleanup fails. Report cleanup warnings and safely reclaim registered temporary directories in later cycles.

This is priority and heartbeat failure detection, not a strict distributed lock or an exactly-once processing guarantee. Asynchronous networks, clock skew, suspended processes and non-atomic automation changes can cause temporary overlap. Keep clocks synchronized and initialize the shared clone before enabling failover. Hard process termination cannot recall an externally accepted command; durable intentions support later recovery but cannot provide external fencing. Changed or missing automation records may require manual resolution, and existing agents must relaunch after configuration changes to obtain current MCP launch context.
