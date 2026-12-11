<?php
require_once __DIR__.'/common.php';
authorize('upload');
queue_ready();
if (isset($_GET['receipt'])) {
    receipt($_GET['receipt']);
    reply(200,array('ok'=>true,'missing'=>true));
}
// Only Rocket Fresh uses a market parameter; the three existing markets keep the plain endpoint.
$fresh=isset($_GET['market']);
if ($fresh && $_GET['market']!==FRESH_SOURCE) denied(400,'unknown market');
$max=$fresh ? FRESH_MAX_GZIP : 8*1024*1024;
$raw=file_get_contents('php://input',false,null,0,$max+1);
if ($raw===false || strlen($raw)>$max) denied(413,'batch too large');
if (substr($raw,0,2)!=="\x1f\x8b") denied(422,'expected gzip');
$id=hash('sha256',$raw);
receipt($id);
if ($fresh) {
    // Never queue a batch no current worker can store; the desktop keeps it in its outbox and retries.
    if (!fresh_worker_ready()) denied(503,'fresh worker unavailable');
    $meta=fresh_envelope($raw);
    if (!$meta) denied(422,'invalid fresh batch');
    // Metadata first: a .fresh.gz is served only once its expected runId/count are on disk.
    atomic_write("$queue/$id.fresh.json",json_encode($meta));
    atomic_write("$queue/$id.fresh.gz",$raw);
    fresh_pending($id);
}
// Publish only a complete file; identical submissions are interchangeable.
atomic_write("$queue/$id.gz",$raw);
receipt($id);
denied(503,'retry receipt');