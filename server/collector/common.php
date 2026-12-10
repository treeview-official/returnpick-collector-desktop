<?php
// NAS Web Station relay. The queue and token hashes live outside the website.
header('Cache-Control: no-store');
function reply($status, $payload) {
    http_response_code($status);
    header('Content-Type: application/json; charset=utf-8');
    echo json_encode($payload);
    exit;
}
function denied($status, $reason) { reply($status, array('ok'=>false, 'error'=>$reason)); }
if ($_SERVER['REQUEST_METHOD'] !== 'POST') denied(405, 'POST required');
$config = require dirname(__DIR__) . '/config.php';
$private = rtrim($config['private_dir'], '/');
$queue = $private . '/desktop-upload-queue';
function authorize($role) {
    global $private;
    $token = isset($_SERVER['HTTP_X_RP_TOKEN']) ? $_SERVER['HTTP_X_RP_TOKEN'] : '';
    $hash = @file_get_contents($private . '/desktop-' . $role . '.sha256');
    if ($hash === false) denied(503, 'relay not configured');
    if (!$token || strlen($token)>300 || !hash_equals(trim($hash),hash('sha256',$token))) denied(401,'authentication required');
}
function queue_ready() {
    global $queue;
    if (!is_dir($queue) && !@mkdir($queue,0700) && !is_dir($queue)) denied(503,'queue unavailable');
}
function atomic_write($file,$bytes) {
    global $queue;
    $tmp = tempnam($queue, 'stage-');
    if ($tmp === false) denied(503,'queue unavailable');
    if (file_put_contents($tmp,$bytes) !== strlen($bytes) || !rename($tmp,$file)) {
        @unlink($tmp); denied(503,'queue write failed');
    }
}
function valid_id($id) {return is_string($id) && preg_match('/^[a-f0-9]{64}$/D',$id);}
function receipt($id) {
    global $queue;
    if (!valid_id($id)) denied(400,'invalid receipt');
    if (is_file("$queue/$id.done")) {
        $result=json_decode(file_get_contents("$queue/$id.done"),true);
        if (empty($result['ok'])) denied(422,'invalid collection');
        reply(200,$result);
    }
    if (is_file("$queue/$id.gz")) reply(202,array('ok'=>false,'pending'=>true,'receipt'=>$id));
}

function price_worker_ready() {
    global $queue;
    $last=@filemtime("$queue/price-worker.ready");
    return $last && time()-$last < 300;
}
