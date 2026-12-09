<?php
require __DIR__.'/common.php';
authorize('upload');
queue_ready();
if (isset($_GET['receipt'])) {
    receipt($_GET['receipt']);
    reply(200,array('ok'=>true,'missing'=>true));
}
$max=8*1024*1024;
$raw=file_get_contents('php://input',false,null,0,$max+1);
if ($raw===false || strlen($raw)>$max) denied(413,'batch too large');
if (substr($raw,0,2)!=="\x1f\x8b") denied(422,'expected gzip');
$id=hash('sha256',$raw);
receipt($id);
// Publish only a complete file; identical submissions are interchangeable.
atomic_write("$queue/$id.gz",$raw);
receipt($id);
denied(503,'retry receipt');
