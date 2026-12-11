<?php
require __DIR__.'/common.php';
authorize('worker');
queue_ready();
$canCheck=($_SERVER['HTTP_X_RP_CHECKS'] ?? '')==='registered_price_check_v1';
$canFresh=($_SERVER['HTTP_X_RP_FRESH'] ?? '')===FRESH_KIND;
if ($canCheck) touch("$queue/price-worker.ready");
if ($canFresh) touch("$queue/fresh-worker.ready");
function drop_batch($id) {
    global $queue;
    foreach (array("$id.price.gz","$id.fresh.gz","$id.gz","$id.fresh.json") as $name)
        if (is_file("$queue/$name")) @unlink("$queue/$name");
}
if (isset($_GET['ack'])) {
    $id=$_GET['ack'];
    if (!valid_id($id)) denied(400,'invalid receipt');
    if (!is_file("$queue/$id.done")) {
        $priceFile=is_file("$queue/$id.price.gz");
        $freshFile=is_file("$queue/$id.fresh.gz");
        if (!$priceFile && !$freshFile && !is_file("$queue/$id.gz")) denied(404,'unknown batch');
        if ($freshFile && !$canFresh) denied(409,'fresh worker required');
        $result=json_decode(file_get_contents('php://input',false,null,0,1024),true);
        if (!is_array($result) || !isset($result['ok']) || !is_bool($result['ok'])) denied(400,'invalid result');
        $ack=array('ok'=>$result['ok']);
        if ($ack['ok'] && $freshFile) {
            // A Fresh receipt names the exact queued run and payload hash and stores every row of it.
            $meta=json_decode((string)@file_get_contents("$queue/$id.fresh.json"),true);
            if (!is_array($meta) || !isset($meta['runId'],$meta['count'])) denied(503,'fresh metadata unavailable');
            foreach (array('source'=>FRESH_SOURCE,'kind'=>FRESH_KIND,'runId'=>$meta['runId'],'receipt'=>$id,'saved'=>$meta['count']) as $k=>$v)
                if (!isset($result[$k]) || $result[$k]!==$v) denied(400,'invalid fresh receipt');
            $ack+=array('source'=>FRESH_SOURCE,'kind'=>FRESH_KIND,'runId'=>$meta['runId'],'receipt'=>$id,'saved'=>$meta['count']);
        } elseif ($ack['ok']) {
            if (!in_array($result['source'],array('returns','goldbox','specials'),true) || !is_int($result['saved']) || $result['saved']<($priceFile?0:1)) denied(400,'invalid counts');
            if ($priceFile) {
                if (($result['kind'] ?? '') !== 'registered_price_check_v1' || !is_int($result['reviewed']) ||
                    $result['reviewed']<1 || $result['reviewed']>8 || $result['saved']>$result['reviewed']) denied(400,'invalid price receipt');
                $ack+=array('kind'=>$result['kind'],'reviewed'=>$result['reviewed']);
            }
            $ack+=array('source'=>$result['source'],'saved'=>$result['saved']);
        }
        atomic_write("$queue/$id.done",json_encode($ack));
    }
    drop_batch($id);
    reply(200,array('ok'=>true));
}
$files=glob("$queue/*.gz");
if ($files===false) denied(503,'queue unavailable');
foreach ($files as $file) {
    $kind=null;
    if (substr($file,-9)==='.price.gz') {
        if (!$canCheck) continue;
        $kind='registered_price_check_v1'; $id=basename($file,'.price.gz');
    } elseif (substr($file,-9)==='.fresh.gz') {
        if (!$canFresh) continue;
        $kind=FRESH_KIND; $id=basename($file,'.fresh.gz');
    } else $id=basename($file,'.gz');
    if (!valid_id($id)) continue;
    if (is_file("$queue/$id.done")) { drop_batch($id); continue; }
    if ($kind===FRESH_KIND && !is_file("$queue/$id.fresh.json")) continue;
    if ($kind) header('X-RP-Kind: '.$kind);
    header('Content-Type: application/octet-stream');
    header('X-RP-Receipt: '.$id);
    readfile($file);exit;
}
http_response_code(204);