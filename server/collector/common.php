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
    if (!is_string($token) || !$token || strlen($token)>300) denied(401,'authentication required');
    $digest=hash('sha256',$token);
    $hash = @file_get_contents($private . '/desktop-' . $role . '.sha256');
    if ($hash === false) denied(503, 'relay not configured');
    if (hash_equals(trim($hash),$digest)) return;
    // Optional, independently revocable PC credentials never authorize a NAS queue worker.
    if ($role==='upload' && preg_match('/^rp_([a-f0-9]{16})_[a-f0-9]{64}$/D',$token,$parts)) {
        $deviceFile=$private.'/desktop-device-'.$parts[1].'.sha256';
        $deviceHash=is_link($deviceFile) ? false : @file_get_contents($deviceFile);
        if ($deviceHash!==false && hash_equals(trim($deviceHash),$digest)) return;
    }
    denied(401,'authentication required');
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
        if (isset($result['kind']) && $result['kind']===FRESH_KIND) header('X-RP-Receipt: '.$id);
        reply(200,$result);
    }
    if (is_file("$queue/$id.gz")) reply(202,array('ok'=>false,'pending'=>true,'receipt'=>$id));
    if (is_file("$queue/$id.fresh.gz")) fresh_pending($id);
}

function price_worker_ready() {
    global $queue;
    $last=@filemtime("$queue/price-worker.ready");
    return $last && time()-$last < 300;
}

// Rocket Fresh (rocketfresh_v1). Capability protocol: a runner able to store Fresh batches sends
// "X-RP-Fresh: rocketfresh_v1" on every worker.php request; that refreshes fresh-worker.ready. Only then
// does rp-agent.php advertise the kind and rp-ingest.php?market=rocketfresh accept new batches, and only such a
// worker is ever handed (or may acknowledge) a <sha>.fresh.gz file. Old workers keep seeing the old queue.
const FRESH_SOURCE = 'rocketfresh';
const FRESH_KIND = 'rocketfresh_v1';
const FRESH_URL = 'https://www.coupang.com/np/categories/393760';
const FRESH_MAX_GZIP = 2097152;
const FRESH_MAX_JSON = 16777216;
const FRESH_MAX_ROWS = 500;
function fresh_worker_ready() {
    global $queue;
    $last=@filemtime("$queue/fresh-worker.ready");
    return $last && time()-$last < 300;
}
function fresh_pending($id) {
    header('X-RP-Receipt: '.$id);
    reply(202,array('ok'=>false,'pending'=>true,'receipt'=>$id,'kind'=>FRESH_KIND));
}
// Envelope check only (the runner does the full row validation). Returns array(runId,count) or null.
function fresh_envelope($raw) {
    $json=@gzdecode($raw,FRESH_MAX_JSON);
    if (!is_string($json) || $json==='') return null;
    $env=json_decode($json,true);
    if (!is_array($env) || !isset($env['source'],$env['data']) || $env['source']!==FRESH_SOURCE || !is_array($env['data'])) return null;
    $d=$env['data'];
    foreach (array('sourceKey'=>FRESH_SOURCE,'kind'=>FRESH_KIND,'sourceUrl'=>FRESH_URL,'status'=>'partial') as $k=>$v)
        if (!isset($d[$k]) || $d[$k]!==$v) return null;
    if (!array_key_exists('collectionComplete',$d) || $d['collectionComplete']!==false || isset($d['checkKind']) || isset($d['origin'])) return null;
    $run=isset($d['runId']) ? $d['runId'] : null;
    if (!is_string($run) || !preg_match('/^[A-Za-z0-9_-]{1,128}$/D',$run)) return null;
    $n=isset($d['productCount']) ? $d['productCount'] : null;
    if (!is_int($n) || $n<1 || $n>FRESH_MAX_ROWS || !isset($d['products']) || !is_array($d['products']) ||
        count($d['products'])!==$n || array_keys($d['products'])!==range(0,$n-1)) return null;
    return array('runId'=>$run,'count'=>$n);
}