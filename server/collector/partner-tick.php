<?php
// Run from DSM as the owner of the private partner credentials.
if (PHP_SAPI !== 'cli') { http_response_code(404); exit; }
require_once dirname(__DIR__) . '/partner_sync.php';
require_once __DIR__ . '/pc-work.php';

function rp_load_deeplink_keys($directory) {
    $file = $directory . '/coupang-partners.json';
    if (is_link($file) || !is_file($file) || (fileperms($file) & 0077) ||
        (function_exists('posix_geteuid') && fileowner($file) !== posix_geteuid()) || filesize($file) > 8192) return false;
    $keys = json_decode(file_get_contents($file), true);
    $names = array('COUPANG_PARTNERS_ACCESS_KEY', 'COUPANG_PARTNERS_SECRET_KEY');
    foreach ($names as $name) {
        if (!is_string($keys[$name] ?? null) || !preg_match('/^[!-~]{4,256}$/D', $keys[$name])) return false;
    }
    foreach ($names as $name) putenv($name . '=' . $keys[$name]);
    return true;
}

function rp_partner_tick($config, $resume = false, $transport = null, $now = null) {
    $directory = dirname($config['partner_links_file']);
    $file = $directory . '/desktop-partner-state.json';
    $lock = fopen($file . '.lock', 'c');
    if (!$lock || !flock($lock, LOCK_EX | LOCK_NB)) return 'sync_busy';
    try {
        $old = rp_partner_json($file, true);
        $audit = $old['audit'] ?? null;
        if (($now ?? time()) - ($audit['at'] ?? 0) >= 86400) {
            $check = rp_partner_sync($config, array('auditExisting'=>true), null, $now);
            if (isset($check['audit'])) $audit = $check['audit'];
        }
        $reason = 'ok';
        if (!$resume && ($old['state'] ?? '') === 'blocked') {
            $reason = $old['reason'];
        } elseif (!getenv('COUPANG_PARTNERS_ACCESS_KEY') || !getenv('COUPANG_PARTNERS_SECRET_KEY')) {
            $reason = 'missing_credentials';
        } else {
            if ($transport === null) {
                $digest = rp_pc_worker_digest(getenv('COUPANG_PARTNERS_ACCESS_KEY'), getenv('COUPANG_PARTNERS_SECRET_KEY'));
                $authFile = $directory . '/pc-partner-worker.json';
                if ((rp_partner_json($authFile, true)['digest'] ?? '') !== $digest) rp_partner_atomic_json($authFile, array('digest'=>$digest));
                $run = rp_pc_step($config, $now ?? time());
            } else {
                $run = rp_partner_sync($config, array('automatic'=>true, 'batchSize'=>1,'maxCalls'=>4), $transport, $now);
            }
            $reason = $run['status'];
            if ($reason === 'api_http_error') $reason .= '_' . $run['httpStatus'];
        }
        $totals = rp_partner_sync($config, array('dryRun'=>true));
        if (!empty($old) && ($old['state'] ?? '') === 'blocked' && !$resume) {
            $state = 'blocked';
        } elseif (in_array($reason, array('ok','max_calls_reached','url_convert_failed'), true) && $totals['status'] === 'ok') {
            $state = $totals['pendingUrls'] ? 'pending' : 'idle';
        } elseif (in_array($reason,array('awaiting_pc','pc_offline'),true)) {
            $state = $reason;
        } elseif (in_array($reason, array('api_cooldown','hourly_budget_exhausted','api_http_error_429'), true)) {
            $state = 'cooldown';
        } elseif (in_array($reason, array('api_rejected','api_http_error_401','api_http_error_403','invalid_api_response','response_original_mismatch'), true)) {
            $state = 'blocked';
        } else {
            $state = 'unavailable';
        }
        $summary = array('state'=>$state, 'reason'=>$reason, 'at'=>$now ?? time());
        if ($audit !== null) $summary['audit'] = $audit;
        if ($totals['status'] === 'ok') {
            $summary += array('ready'=>$totals['ready'], 'pending'=>$totals['pendingUrls'], 'review'=>$totals['needsReview'],
                'deferred'=>$totals['deferredUrls'] ?? 0);
        }
        rp_partner_atomic_json($file, $summary);
        return $state;
    } finally {
        flock($lock, LOCK_UN);
        fclose($lock);
    }
}

if (realpath($_SERVER['SCRIPT_FILENAME']) === __FILE__) {
    $config = require dirname(__DIR__) . '/config.php';
    if (!getenv('COUPANG_PARTNERS_ACCESS_KEY') || !getenv('COUPANG_PARTNERS_SECRET_KEY')) {
        rp_load_deeplink_keys(dirname($config['partner_links_file']));
    }
    echo rp_partner_tick($config, in_array('--resume', $argv, true)) . PHP_EOL;
}
