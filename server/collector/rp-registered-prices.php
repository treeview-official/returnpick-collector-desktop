<?php
require __DIR__.'/common.php';
authorize('upload');
queue_ready();
if (!price_worker_ready()) denied(503,'price worker unavailable');
$raw=file_get_contents('php://input',false,null,0,131073);
if (!$raw || strlen($raw)>131072 || substr($raw,0,2)!=="\x1f\x8b") denied(422,'invalid price batch');
$id=hash('sha256',$raw);
receipt($id);
atomic_write("$queue/$id.price.gz",$raw);
reply(202,array('ok'=>false,'pending'=>true,'receipt'=>$id));
