<?php
// Private mailbox shared by the catalogue worker and the authenticated PC relay.
if (realpath($_SERVER['SCRIPT_FILENAME'] ?? '') === __FILE__) { http_response_code(404); exit; }
require_once dirname(__DIR__) . '/partner_sync.php';

function rp_pc_worker_digest($access, $secret) {
    return hash('sha256', hash_hmac('sha256', 'returnpick:pc-worker:v1:' . $access, $secret));
}

function rp_pc_refresh_id($config, $now) {
    $cache = rp_partner_json($config['partner_links_file'], true);
    if (!rp_partner_cache_valid($cache)) return null;
    $catalogue = rp_partner_catalogue($config['catalogue_file']);
    $oldest = $now - 7 * 86400;
    $candidate = null;
    foreach ($cache['links'] as $id => $record) {
        $source = $catalogue['products'][$id]['sourceUrl'] ?? null;
        if (!$source || ($record['status'] ?? '') !== 'ready' ||
            ($record['validation']['method'] ?? '') === 'manual_browser' ||
            ($record['sourceHash'] ?? '') !== hash('sha256',$source)) continue;
        $last = strtotime($record['refreshAttemptAt'] ?? $record['updatedAt'] ?? '') ?: 0;
        if ($last < $oldest) { $oldest = $last; $candidate = $id; }
    }
    return $candidate;
}

function rp_pc_step($config, $now) {
    $dir = dirname($config['partner_links_file']);
    $jobFile = $dir . '/pc-partner-job.json';
    $receiptFile = $dir . '/pc-partner-receipt.json';
    $job = rp_partner_json($jobFile, true);
    if ($job) {
        $receipt = rp_partner_json($receiptFile, true);
        if ($receipt && $receipt['id'] === $job['id']) {
            $result = rp_partner_sync($config, array('automatic'=>true, 'desktopDelivery'=>$job['source'],'refreshId'=>$job['refreshId'] ?? null),
                function () use ($receipt) { return $receipt['response']; }, $now);
            if (in_array($result['status'], array('sync_busy','local_data_error','cache_write_failed','cache_commit_failed'), true)) return $result;
            // Keep the receipt until the next one replaces it. A client can acknowledge a lost reply.
            if (!unlink($jobFile)) throw new RuntimeException('job_cleanup_failed');
            if ($result['status'] !== 'ok') return $result;
        } elseif ($job['expires'] > $now) {
            return array('status'=>'awaiting_pc');
        } else {
            if (!unlink($jobFile)) throw new RuntimeException('job_cleanup_failed');
        }
    }
    $heartbeat = @filemtime($dir . '/pc-partner-online');
    if (!$heartbeat || $now - $heartbeat > 150) return array('status'=>'pc_offline');
    // Reserve from the shared hourly limit before making the request available to a PC.
    // This transport never contacts Coupang or gives the PC a server signing header.
    $refreshId = intdiv($now,300) % 4 === 0 ? rp_pc_refresh_id($config,$now) : null;
    $send = function ($body) use ($jobFile, $now, &$refreshId) {
            $source = json_decode($body,true)['coupangUrls'][0];
            rp_partner_atomic_json($jobFile, array('id'=>bin2hex(random_bytes(24)), 'source'=>$source,'expires'=>$now+300,'refreshId'=>$refreshId));
            throw new RpPartnerFailure('awaiting_pc');
    };
    $options = array('automatic'=>true,'batchSize'=>1,'maxCalls'=>1);
    $result = rp_partner_sync($config,$options + array('refreshId'=>$refreshId),$send,$now);
    if ($result['status'] === 'ok' && $refreshId === null) {
        $refreshId = rp_pc_refresh_id($config,$now);
        if ($refreshId !== null) return rp_partner_sync($config,$options + array('refreshId'=>$refreshId),$send,$now);
    }
    return $result;
}

function rp_pc_relay($dir, $action, $input, $now) {
    $lock = fopen($dir . '/pc-partner-relay.lock', 'c');
    if (!$lock || !flock($lock, LOCK_EX)) throw new RuntimeException('relay_busy');
    try {
        if (!touch($dir . '/pc-partner-online')) throw new RuntimeException('heartbeat_failed');
        $job = rp_partner_json($dir . '/pc-partner-job.json', true);
        $leaseFile = $dir . '/pc-partner-lease.json';
        $receiptFile = $dir . '/pc-partner-receipt.json';
        $lease = rp_partner_json($leaseFile, true);
        if ($action === 'claim') {
            if (!$job || $job['expires'] <= $now+30 || ($lease['id'] ?? '') === $job['id']) return array('ok'=>true,'job'=>null);
            $lease = array('id'=>$job['id'],'nonce'=>bin2hex(random_bytes(24)));
            rp_partner_atomic_json($leaseFile, $lease);
            return array('ok'=>true, 'job'=>$lease + array('source'=>$job['source']));
        }
        if ($action !== 'finish' || !isset($input['id'],$input['nonce']) || !is_string($input['nonce'])) return array('ok'=>false);
        $receipt = rp_partner_json($receiptFile, true);
        if ($receipt && $receipt['id'] === $input['id'] && hash_equals($receipt['nonce'],$input['nonce'])) return array('ok'=>true);
        if (!$job || !$lease || $job['id'] !== $input['id'] || $lease['id'] !== $job['id'] || !hash_equals($lease['nonce'],$input['nonce'])) return array('ok'=>true,'expired'=>true);
        $response = $input['response'] ?? null;
        if (!is_array($response) || !is_int($response['status'] ?? null) || $response['status'] < 0 || $response['status'] > 599) return array('ok'=>false);
        rp_partner_atomic_json($receiptFile, array('id'=>$job['id'],'nonce'=>$lease['nonce'],'response'=>$response));
        return array('ok'=>true);
    } finally { flock($lock, LOCK_UN); fclose($lock); }
}
