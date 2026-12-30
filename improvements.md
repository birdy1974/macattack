2026-12-23
- also check how many parallel streams the portal/Mac address can handle ( check https://github.com/ahXN00/OwnTV for ideas of the code) — done: paced 1→4 simultaneous-stream ramp (src/lib/parallel-streams.ts), honours declared max_connections, stops on HTTP 458/429 or bitrate degradation; result shown as “N/4 parallel streams sustained” in the results table, quality detail panel, scan log and CSV/TXT/JSON export (Stalker + Xtream)
- 


2026-10-03
- check and confirm if "Only keep MACs expiring on or after" check is done on final "expire date"
- user should be able to change the order of the "📋 Output Fields" with drag and drop of the field names
- include ffmpeg to solve "Picture checks skipped: ffmpeg is not installed (optional: enables freeze/black detection, thumbnails, fps and bitrate checks)". if possible use hardware option on synology nas ds918+, with fallback for software ffmpeg
- at startup make macattect picture bigger
- also add "Actions" buttons (start/stop, download csv/txt) to main top menu (next to other buttons
- investigate by thorough deep search if there is a way to automatically get/download urls for the proxy pool
- advise on User-agent candidates list
