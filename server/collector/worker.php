<?php
require __DIR__.'/common.php';
authorize('worker');
queue_ready();
if (isset($_GET['ack'])) {
    $id=$_GET['ack'];
    if (!valid_id($id)) denied(400,'invalid receipt');
    if (!is_file("$queue/$id.done")) {
        if (!is_file("$queue/$id.gz")) denied(404,'unknown batch');
        $result=json_decode(file_get_contents('php://input',false,null,0,1024),true);
        if (!is_array($result) || !isset($result['ok']) || !is_bool($result['ok'])) denied(400,'invalid result');
        $ack=array('ok'=>$result['ok']);
        if ($ack['ok']) {
            if (!in_array($result['source'],array('returns','goldbox','specials'),true) || !is_int($result['saved']) || $result['saved']<1) denied(400,'invalid counts');
            $ack+=array('source'=>$result['source'],'saved'=>$result['saved']);
        }
        atomic_write("$queue/$id.done",json_encode($ack));
    }
    if (is_file("$queue/$id.gz")) unlink("$queue/$id.gz");
    reply(200,array('ok'=>true));
}
$files=glob("$queue/*.gz");
if ($files===false) denied(503,'queue unavailable');
foreach ($files as $file) {
    $id=basename($file,'.gz');
    if (!valid_id($id)) continue;
    if (is_file("$queue/$id.done")) { @unlink($file); continue; }
    header('Content-Type: application/octet-stream');
    header('X-RP-Receipt: '.$id);
    readfile($file);exit;
}
http_response_code(204);
