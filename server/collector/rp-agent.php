<?php
require __DIR__.'/common.php';
authorize('upload');
queue_ready();
$response = array('ok'=>true,'commands'=>array(),'mode'=>'nas-upload','capabilities'=>price_worker_ready()?array('registered_price_check_v1'):array());
$file = isset($config['partner_links_file']) ? dirname($config['partner_links_file']) . '/desktop-partner-state.json' : null;
if ($file && is_file($file) && !is_link($file) && filesize($file) < 2048) {
    $stats = json_decode(@file_get_contents($file), true);
    if (is_array($stats) && isset($stats['state'], $stats['at'])) {
        $response['partnerLinks'] = array_intersect_key($stats, array_flip(array('state','at','ready','pending','review')));
        if (time() - $stats['at'] > 900) $response['partnerLinks']['state'] = 'offline';
    }
}
reply(200,$response);
