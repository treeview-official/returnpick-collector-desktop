<?php
require __DIR__.'/common.php';
authorize('upload');
queue_ready();
// Each kind is advertised only while a worker that declared it has polled within the last 5 minutes.
$capabilities = array();
if (price_worker_ready()) $capabilities[] = 'registered_price_check_v1';
if (fresh_worker_ready()) $capabilities[] = FRESH_KIND;
$response = array('ok'=>true,'commands'=>array(),'mode'=>'nas-upload','capabilities'=>$capabilities);
$file = isset($config['partner_links_file']) ? dirname($config['partner_links_file']) . '/desktop-partner-state.json' : null;
if ($file && is_file($file) && !is_link($file) && filesize($file) < 2048) {
    $stats = json_decode(@file_get_contents($file), true);
    if (is_array($stats) && isset($stats['state'], $stats['at'])) {
        $response['partnerLinks'] = array_intersect_key($stats, array_flip(array('state','at','ready','pending','review')));
        if (time() - $stats['at'] > 900) $response['partnerLinks']['state'] = 'offline';
    }
}

// Admin page relay (admin.php): the PC's last reported state, a short event log and fixed remote commands.
// Commands are written only by an authenticated admin and expire after 30 minutes if no PC picks them up.
function agent_text($value, $max) {
    if (!is_string($value)) return null;
    $value = trim(preg_replace('/[\x00-\x1F\x7F]+/u', ' ', $value));
    return preg_match('/^.{0,' . $max . '}/us', $value, $m) ? $m[0] : null;
}
function agent_json($file, $default) {
    if (!is_file($file) || is_link($file) || filesize($file) > 262144) return $default;
    $value = json_decode((string) @file_get_contents($file), true);
    return is_array($value) ? $value : $default;
}
function agent_save($file, $value) {
    $tmp = @tempnam(dirname($file), '.agent-');
    if ($tmp === false) return;
    @chmod($tmp, 0660);
    $json = json_encode($value, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    if (@file_put_contents($tmp, $json) !== strlen($json) || !@rename($tmp, $file)) @unlink($tmp);
}
try {
    $agentDir = $private . '/agent';
    if (!is_dir($agentDir)) { $old = umask(0007); @mkdir($agentDir, 0770); umask($old); }
    if (is_dir($agentDir) && !is_link($agentDir) && is_writable($agentDir)) {
        $action = isset($_GET['action']) && is_string($_GET['action']) ? $_GET['action'] : 'poll';
        $raw = file_get_contents('php://input', false, null, 0, 16385);
        $body = is_string($raw) && strlen($raw) <= 16384 ? json_decode($raw, true) : null;
        $agent = is_array($body) ? agent_text($body['agent'] ?? '', 40) : '';
        $lock = fopen($agentDir . '/agent.lock', 'c');
        if ($lock && flock($lock, LOCK_EX)) {
            try {
                $now = time();
                if ($action === 'poll' && is_array($body)) {
                    $state = is_array($body['state'] ?? null) ? $body['state'] : array();
                    $clean = array();
                    foreach (array('phase'=>40,'source'=>20,'lastAction'=>300,'nextRunAt'=>40,'version'=>20) as $key => $max) {
                        $text = agent_text($state[$key] ?? null, $max);
                        if ($text !== null) $clean[$key] = $text;
                    }
                    foreach (array('count','outbox') as $key) if (isset($state[$key]) && is_int($state[$key]) && $state[$key] >= 0) $clean[$key] = $state[$key];
                    if (isset($state['repeat'])) $clean['repeat'] = $state['repeat'] === true;
                    agent_save($agentDir . '/status.json', array('agent'=>$agent ?: 'pc','at'=>$now,'state'=>$clean));
                    $commands = agent_json($agentDir . '/commands.json', array());
                    $changed = false;
                    foreach ($commands as &$command) {
                        if (($command['status'] ?? '') !== 'queued') continue;
                        if ($now - (int) ($command['at'] ?? 0) > 1800) { $command['status'] = 'expired'; $changed = true; continue; }
                        $response['commands'][] = array('id'=>$command['id'],'command'=>$command['command'],'source'=>$command['source'] ?? null);
                        $command['status'] = 'sent'; $command['sentAt'] = $now; $changed = true;
                    }
                    unset($command);
                    if ($changed) agent_save($agentDir . '/commands.json', $commands);
                } elseif ($action === 'ack' && is_array($body) && isset($body['id']) && is_string($body['id'])) {
                    $commands = agent_json($agentDir . '/commands.json', array());
                    foreach ($commands as &$command) {
                        if (($command['id'] ?? '') !== $body['id']) continue;
                        $command['status'] = 'done'; $command['doneAt'] = $now;
                        $command['result'] = agent_text($body['result'] ?? '', 200);
                    }
                    unset($command);
                    agent_save($agentDir . '/commands.json', $commands);
                } elseif ($action === 'event' && is_array($body)) {
                    $level = in_array($body['level'] ?? '', array('info','warn','error'), true) ? $body['level'] : 'info';
                    $message = agent_text($body['message'] ?? '', 300);
                    if ($message) {
                        $events = agent_json($agentDir . '/events.json', array());
                        $events[] = array('at'=>$now,'level'=>$level,'message'=>$message);
                        agent_save($agentDir . '/events.json', array_slice($events, -200));
                    }
                }
            } finally {
                flock($lock, LOCK_UN);
                fclose($lock);
            }
        }
    }
} catch (Throwable $error) {
    error_log('Loupang agent relay failure: ' . get_class($error));
}
reply(200,$response);
