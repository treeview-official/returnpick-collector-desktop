<?php
require __DIR__ . '/common.php';
authorize('upload');
require_once __DIR__ . '/pc-work.php';
$dir = dirname($config['partner_links_file']);
$credential = $_SERVER['HTTP_X_RP_WORKER'] ?? '';
$digest = rp_partner_json($dir . '/pc-partner-worker.json', true);
if (!is_string($credential) || !preg_match('/^[0-9a-f]{64}$/D',$credential) ||
    !hash_equals($digest['digest'] ?? '', hash('sha256',$credential))) denied(403,'worker authentication required');
$raw = file_get_contents('php://input', false, null, 0, 65537);
if ($raw === false || strlen($raw) > 65536) denied(413,'response too large');
$input = json_decode($raw,true);
if (!is_array($input)) denied(400,'invalid request');
try { $reply = rp_pc_relay($dir, $_GET['action'] ?? '', $input, time()); }
catch (Throwable $error) { denied(503,'worker unavailable'); }
reply($reply['ok'] ? 200 : 400, $reply);
