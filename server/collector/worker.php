<?php
require __DIR__.'/common.php';
authorize('worker');
queue_ready();
$canCheck=($_SERVER['HTTP_X_RP_CHECKS'] ?? '')==='registered_price_check_v1';
if ($canCheck) touch("$queue/price-worker.ready");
if (isset($_GET['ack'])) {
    $id=$_GET['ack'];
    if (!valid_id($id)) denied(400,'invalid receipt');
    if (!is_file("$queue/$id.done")) {
        $priceFile=is_file("$queue/$id.price.gz");
        if (!$priceFile && !is_file("$queue/$id.gz")) denied(404,'unknown batch');
        $result=json_decode(file_get_contents('php://input',false,null,0,1024),true);
        if (!is_array($result) || !isset($result['ok']) || !is_bool($result['ok'])) denied(400,'invalid result');
        $ack=array('ok'=>$result['ok']);
        if ($ack['ok']) {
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
    if (is_file("$queue/$id.price.gz")) unlink("$queue/$id.price.gz");
    if (is_file("$queue/$id.gz")) unlink("$queue/$id.gz");
    reply(200,array('ok'=>true));
}
$files=glob("$queue/*.gz");
if ($files===false) denied(503,'queue unavailable');
foreach ($files as $file) {
    $isCheck=substr($file,-9)==='.price.gz';
    if ($isCheck && !$canCheck) continue;
    $id=basename($file,$isCheck?'.price.gz':'.gz');
    if (!valid_id($id)) continue;
    if (is_file("$queue/$id.done")) { @unlink($file); continue; }
    if ($isCheck) header('X-RP-Kind: registered_price_check_v1');
    header('Content-Type: application/octet-stream');
    header('X-RP-Receipt: '.$id);
    readfile($file);exit;
}
http_response_code(204);
