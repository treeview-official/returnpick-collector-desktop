<?php
// Only the configured PC can reserve API calls or register verified responses.
// No product rows reach the existing queue until the whole wire batch passes.
require_once __DIR__.'/common.php';
authorize('upload');
require_once __DIR__.'/preflight.php';
$file=$config['partner_links_file'];
$auth=rp_partner_json(dirname($file).'/pc-partner-worker.json',true);
$proof=$_SERVER['HTTP_X_RP_WORKER'] ?? '';
if (!is_string($proof) || !preg_match('/^[0-9a-f]{64}$/D',$proof) ||
    !hash_equals($auth['digest'] ?? '',hash('sha256',$proof))) denied(403,'worker authentication required');
$action=$_GET['action'] ?? '';
try {
    if ($action==='ingest') {
        $raw=file_get_contents('php://input',false,null,0,8388609);
        if (!$raw || strlen($raw)>8388608) denied(413,'batch too large');
        queue_ready();
        receipt(hash('sha256',$raw));
        $json=@gzdecode($raw,48*1024*1024);
        $batch=$json===false ? null : json_decode($json,true);
        unset($json);
        if (!rp_preflight_batch($batch, rp_partner_json($file), isset($_GET['market']))) denied(409,'unverified option');
        unset($batch,$raw);
        require __DIR__.'/rp-ingest.php';
        exit;
    }
    $raw=file_get_contents('php://input',false,null,0,524289);
    if (strlen($raw)>524288) denied(413,'request too large');
    $input=json_decode($raw,true);
    if (!is_array($input)) denied(400,'invalid request');
    reply(200,rp_preflight($file,$action,$input,time()));
} catch (RpPartnerFailure $error) {
    denied(409,$error->getMessage());
} catch (Throwable $error) { denied(503,'preflight unavailable'); }
