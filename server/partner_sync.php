<?php
if (PHP_SAPI !== 'cli' && realpath($_SERVER['SCRIPT_FILENAME'] ?? '') === __FILE__) { http_response_code(403); exit; }
require_once __DIR__ . '/partner_links.php';

class RpPartnerFailure extends RuntimeException {
    public $httpStatus;
    public $apiCode;
    public $retryAfter;
    public function __construct($reason, $http = 0, $api = null, $retry = 0) {
        parent::__construct($reason);
        $this->httpStatus = $http;
        $this->apiCode = $api;
        $this->retryAfter = $retry;
    }
}

function rp_partner_atomic_json($file, $value) {
    $directory = realpath(dirname($file));
    if (!$directory || !is_writable($directory) || is_link($file)) throw new RpPartnerFailure('cache_not_writable');
    $json = json_encode($value, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_PRETTY_PRINT);
    if ($json === false) throw new RpPartnerFailure('cache_encoding_failed');
    $temp = tempnam($directory, '.partner-');
    if (!$temp || dirname($temp) !== $directory) throw new RpPartnerFailure('cache_temp_failed');
    try {
        if (!chmod($temp, 0660)) throw new RpPartnerFailure('cache_permissions_failed');
        $stream = fopen($temp, 'wb');
        if (!$stream) throw new RpPartnerFailure('cache_write_failed');
        try {
            $offset = 0;
            while ($offset < strlen($json)) {
                $length = fwrite($stream, substr($json, $offset));
                if (!$length) throw new RpPartnerFailure('cache_write_failed');
                $offset += $length;
            }
            if (!fflush($stream)) throw new RpPartnerFailure('cache_flush_failed');
        } finally { fclose($stream); }
        if (!rename($temp, $file)) throw new RpPartnerFailure('cache_commit_failed');
        $temp = null;
    } finally {
        if ($temp && is_file($temp) && dirname($temp) === $directory) unlink($temp);
    }
}

function rp_partner_api($urls, $access, $secret, $transport = null, $now = null, &$metadata = null) {
    $path = '/v2/providers/affiliate_open_api/apis/openapi/v1/deeplink';
    $date = gmdate('ymd\THis\Z', $now === null ? time() : $now);
    $signature = hash_hmac('sha256', $date . 'POST' . $path, $secret);
    $headers = array('Content-Type: application/json; charset=utf-8', 'Accept: application/json',
        'Authorization: CEA algorithm=HmacSHA256, access-key=' . $access .
        ', signed-date=' . $date . ', signature=' . $signature);
    $body = json_encode(array('coupangUrls' => array_values($urls)), JSON_UNESCAPED_SLASHES);
    if ($body === false) throw new RpPartnerFailure('invalid_api_payload');
    if ($transport) {
        $response = $transport($body, $headers, $path);
    } else {
        if (!extension_loaded('curl')) throw new RpPartnerFailure('curl_unavailable');
        $handle = curl_init('https://api-gateway.coupang.com' . $path);
        $received = '';
        $retryAfter = 0;
        curl_setopt_array($handle, array(
            CURLOPT_POST => true, CURLOPT_HTTPHEADER => $headers, CURLOPT_POSTFIELDS => $body,
            CURLOPT_RETURNTRANSFER => true, CURLOPT_CONNECTTIMEOUT => 5, CURLOPT_TIMEOUT => 20,
            CURLOPT_FOLLOWLOCATION => false, CURLOPT_SSL_VERIFYPEER => true, CURLOPT_SSL_VERIFYHOST => 2,
            CURLOPT_WRITEFUNCTION => function ($handle, $chunk) use (&$received) {
                if (strlen($received) + strlen($chunk) > 2 * 1024 * 1024) return 0;
                $received .= $chunk;
                return strlen($chunk);
            },
            CURLOPT_HEADERFUNCTION => function ($handle, $line) use (&$retryAfter) {
                if (preg_match('/^Retry-After:\s*([0-9]+)\s*$/i', trim($line), $match)) {
                    $retryAfter = min(86400, (int) $match[1]);
                }
                return strlen($line);
            },
        ));
        $ok = curl_exec($handle);
        $status = (int) curl_getinfo($handle, CURLINFO_HTTP_CODE);
        curl_close($handle);
        if ($ok === false) throw new RpPartnerFailure('api_transport_failed', $status);
        $response = array('status' => $status, 'body' => $received, 'retryAfter' => $retryAfter);
    }
    $status = (int) ($response['status'] ?? 0);
    if ($status < 200 || $status >= 300) {
        throw new RpPartnerFailure('api_http_error', $status, null, (int) ($response['retryAfter'] ?? 0));
    }
    $data = is_string($response['body'] ?? null) ? json_decode($response['body'], true) : ($response['body'] ?? null);
    if (!is_array($data) || !array_key_exists('rCode', $data)) throw new RpPartnerFailure('invalid_api_response', $status);
    $apiCode = (string) $data['rCode'];
    if ($apiCode !== '0') {
        $message = strtolower(trim(is_string($data['rMessage'] ?? null) ? $data['rMessage'] : ''));
        $reason = $apiCode === '400' && $message === 'url convert failed' ? 'url_convert_failed' : 'api_rejected';
        throw new RpPartnerFailure($reason, $status, preg_match('/^[0-9]{1,8}$/D', $apiCode) ? $apiCode : 'other', (int) ($response['retryAfter'] ?? 0));
    }
    if (!isset($data['data']) || !is_array($data['data'])) throw new RpPartnerFailure('invalid_api_response', $status, '0');
    $metadata = array('httpStatus' => $status, 'apiCode' => $apiCode);
    return $data['data'];
}

function rp_partner_pilot_valid($cache, $catalogue) {
    $pilot = $cache['pilotValidation'] ?? null;
    if (!is_array($pilot) || !rp_partner_id_valid($pilot['id'] ?? null)) return false;
    $id = $pilot['id'];
    $source = $catalogue['products'][$id]['sourceUrl'] ?? null;
    $record = $cache['links'][$id] ?? null;
    return $source && is_array($record) && ($record['status'] ?? '') === 'ready' &&
        ($pilot['sourceHash'] ?? '') === hash('sha256', $source) &&
        ($record['sourceHash'] ?? '') === $pilot['sourceHash'] &&
        ($record['validation']['method'] ?? '') === 'manual_browser' &&
        !empty($record['validation']['optionsConfirmed']) && !empty($record['validation']['priceConfirmed']) &&
        rp_valid_partner_short_url($record['shortenUrl'] ?? null);
}

function rp_partner_candidates($catalogue, $cache, $id, $retryReview = false) {
    $result = array('urls' => array(), 'ready' => 0, 'review' => 0, 'invalid' => 0);
    $rows = $id !== null ? array($id => $catalogue['products'][$id]) : $catalogue['products'];
    foreach ($rows as $productId => $row) {
        $source = $row['sourceUrl'];
        if ($source === null) { $result['invalid']++; continue; }
        $record = $cache['links'][$productId] ?? null;
        if (rp_ready_url($cache,$productId,$source,$row['offerCheck']??null)) { $result['ready']++; continue; }
        if (is_array($record) && ($record['sourceHash'] ?? '') === hash('sha256', $source)) {
            // A reviewed API response without a short URL is terminal for this source until an explicit retry.
            if (($record['status'] ?? '') === 'needs_review' && !$retryReview) { $result['review']++; continue; }
            if (($record['status'] ?? '') === 'ready' && rp_valid_partner_short_url($record['shortenUrl'] ?? null)) {
                $result['ready']++; continue;
            }
        }
        if (!isset($result['urls'][$source])) $result['urls'][$source] = array();
        $result['urls'][$source][] = $productId;
    }
    return $result;
}

// Automatic issuance order. Goldbox deals rotate daily and specials end, so they go first. A return option link is
// only usable while a fresh listing observation verifies the offer, so returns follow; returns not seen for 30 days
// (usually gone from Coupang) and deals ending within 15 minutes are deferred instead of spending API calls.
// A row without a readable observation time is never deferred.
const RP_PARTNER_RETURN_DEFER_SECONDS = 2592000;
const RP_PARTNER_DEAL_MIN_REMAINING = 900;
function rp_partner_issue_rank($product, $now) {
    if (!is_array($product)) return null;
    $market = $product['source'] ?? '';
    if ($market === 'goldbox' || $market === 'specials') {
        $ends = is_string($product['endsAt'] ?? null) ? strtotime($product['endsAt']) : false;
        if ($ends !== false && $ends <= $now + RP_PARTNER_DEAL_MIN_REMAINING) return null;
        return $market === 'goldbox' ? 0 : 1;
    }
    if (($product['offerCheck'] ?? null) === 'verified') return 2;
    $seen = is_string($product['observedAt'] ?? null) ? strtotime($product['observedAt']) : false;
    if ($seen !== false && $seen < $now - RP_PARTNER_RETURN_DEFER_SECONDS) return null; // unknown age is not deferred
    return 3;
}
function rp_partner_issue_order($catalogue, $urls, $now) {
    $ranked = array();
    $deferred = 0;
    $index = 0;
    foreach ($urls as $source => $ids) {
        $best = null;
        $position = PHP_INT_MAX;
        foreach ($ids as $productId) {
            $product = $catalogue['products'][$productId] ?? null;
            $rank = rp_partner_issue_rank($product, $now);
            if ($rank === null) continue;
            $at = is_int($product['position'] ?? null) ? $product['position'] : PHP_INT_MAX;
            if ($best === null || $rank < $best || ($rank === $best && $at < $position)) { $best = $rank; $position = $at; }
        }
        if ($best === null) { $deferred++; continue; }
        $ranked[] = array($best, $position, $index++, $source, $ids);
    }
    usort($ranked, function ($a, $b) {
        if ($a[0] !== $b[0]) return $a[0] < $b[0] ? -1 : 1;
        if ($a[1] !== $b[1]) return $a[1] < $b[1] ? -1 : 1;
        return $a[2] < $b[2] ? -1 : 1;
    });
    $ordered = array();
    foreach ($ranked as $row) $ordered[$row[3]] = $row[4];
    return array('urls' => $ordered, 'deferred' => $deferred);
}

// Coupang Partners guide, p. 33: APIs other than Search and Report.
const RP_PARTNER_DEEPLINK_HOURLY_LIMIT = 100;

// Caller holds the existing partner cache lock for all rate-ledger updates.
function rp_partner_rate($file, $now) {
    $rate = rp_partner_json($file, true) ?? array('version'=>1,'calls'=>array(),'pausedUntil'=>0);
    if (($rate['version'] ?? null) !== 1 || !is_array($rate['calls'] ?? null) || !is_int($rate['pausedUntil'] ?? null)) throw new RpPartnerFailure('invalid_rate_ledger');
    foreach ($rate['calls'] as $stamp) if (!is_int($stamp) || $stamp < 0) throw new RpPartnerFailure('invalid_rate_ledger');
    $rate['calls'] = array_values(array_filter($rate['calls'], function($stamp) use ($now) { return $stamp > $now-3600; }));
    return $rate;
}
function rp_partner_wait_seconds($rate, $now) {
    $until = $rate['pausedUntil'];
    if (count($rate['calls']) >= RP_PARTNER_DEEPLINK_HOURLY_LIMIT) {
        $until = max($until, min($rate['calls']) + 3600);
    }
    return max(0, $until - $now);
}
function rp_partner_reserve(&$rate, $now) {
    if ($rate['pausedUntil'] > $now) throw new RpPartnerFailure('api_cooldown');
    if (rp_partner_wait_seconds($rate, $now)) throw new RpPartnerFailure('hourly_budget_exhausted');
    $rate['calls'][] = $now;
}

function rp_partner_sync($config, $options, $transport = null, $fixedNow = null) {
    if (PHP_SAPI !== 'cli') throw new RuntimeException('CLI only');
    $report = array('status' => 'ok', 'mode' => !empty($options['dryRun']) ? 'dry_run' : 'sync',
        'products' => 0, 'pendingUrls' => 0, 'ready' => 0, 'needsReview' => 0, 'invalid' => 0,
        'converted' => 0, 'calls' => 0, 'httpStatus' => null, 'apiCode' => null);
    $lock = null;
    $clock = function () use ($fixedNow) { return $fixedNow === null ? time() : $fixedNow; };
    try {
        $catalogue = rp_partner_catalogue($config['catalogue_file']);
        $report['products'] = count($catalogue['products']);
        if (!$catalogue['complete']) throw new RpPartnerFailure('incomplete_catalogue');
        $id = $options['id'] ?? null;
        if ($id !== null && (!rp_partner_id_valid($id) || !isset($catalogue['products'][$id]))) throw new RpPartnerFailure('unknown_product');
        $file = $config['partner_links_file'];
        $cache = rp_partner_json($file, true);
        if ($cache === null) $cache = array('version' => 1, 'links' => array());
        if (!rp_partner_cache_valid($cache)) throw new RpPartnerFailure('invalid_cache');
        if (!empty($options['dryRun'])) {
            $pending = rp_partner_candidates($catalogue, $cache, $id, !empty($options['retryReview']));
            if ($id === null) {
                $issue = rp_partner_issue_order($catalogue, $pending['urls'], $clock());
                $pending['urls'] = $issue['urls'];
                $report['deferredUrls'] = $issue['deferred'];
            }
            $report['pendingUrls'] = count($pending['urls']);
            $report['ready'] = $pending['ready'];
            $report['needsReview'] = $pending['review'];
            $report['invalid'] = $pending['invalid'];
            return $report; // No keys, quota reservations, locks or cache writes in dry-run mode.
        }
        if (is_link($file . '.lock')) throw new RpPartnerFailure('invalid_lock');
        $lock = fopen($file . '.lock', 'c');
        if (!$lock || !flock($lock, LOCK_EX | LOCK_NB)) throw new RpPartnerFailure('sync_busy');
        // Another worker may have committed a cache between our first read and the lock.
        $cache = rp_partner_json($file, true) ?? array('version' => 1, 'links' => array());
        if (!rp_partner_cache_valid($cache)) throw new RpPartnerFailure('invalid_cache');
        if (isset($options['approveId'])) {
            $approveId = $options['approveId'];
            $source = $catalogue['products'][$approveId]['sourceUrl'] ?? null;
            $record = $cache['links'][$approveId] ?? null;
            $hash = $source ? hash('sha256', $source) : null;
            if (!$source || !is_array($record) || ($record['status'] ?? '') !== 'needs_review' ||
                ($record['sourceHash'] ?? null) !== $hash || ($options['sourceHash'] ?? null) !== $hash ||
                empty($options['verifiedOptions']) || empty($options['verifiedPrice']) ||
                !in_array($record['reason'] ?? '', array('pilot_browser_check', 'missing_landing', 'invalid_landing', 'used_context_review'), true) ||
                !rp_valid_partner_short_url($record['shortenUrl'] ?? null)) throw new RpPartnerFailure('manual_review_required');
            $record['status'] = 'ready';
            $record['reason'] = 'manual_verified';
            $record['validation'] = array('method' => 'manual_browser', 'optionsConfirmed' => true,
                'priceConfirmed' => true, 'checkedAt' => gmdate('c', $clock()));
            $cache['links'][$approveId] = $record;
            $cache['pilotValidation'] = array('id' => $approveId, 'sourceHash' => $hash, 'checkedAt' => gmdate('c', $clock()));
            $cache['updatedAt'] = gmdate('c', $clock());
            rp_partner_atomic_json($file, $cache);
            $report['mode'] = 'approve';
            $report['ready'] = 1;
            return $report;
        }
        $pilotVerified = rp_partner_pilot_valid($cache, $catalogue);
        if (!empty($options['auditExisting'])) {
            $audit = array('at'=>$clock(),'checked'=>0,'matched'=>0,'review'=>0,'sourceChanged'=>0,'unlisted'=>0,'quarantined'=>0);
            foreach ($cache['links'] as $productId => &$record) {
                $source = $catalogue['products'][$productId]['sourceUrl'] ?? null;
                if (!$source) { $audit['unlisted']++; continue; }
                if (!is_array($record) || ($record['sourceHash'] ?? '') !== hash('sha256',$source)) {
                    $audit['sourceChanged']++;
                    continue; // The resolver already ignores stale records; normal issuance handles the new URL.
                }
                $audit['checked']++;
                if (rp_option_candidate($cache,$productId,$record) &&
                    rp_ready_url($cache,$productId,$source,$catalogue['products'][$productId]['offerCheck']??null)) {
                    $audit['matched']++; continue;
                }
                if (($record['status'] ?? '') !== 'ready') { $audit['review']++; continue; }
                $check = rp_partner_landing_check($source,$record['landingUrl'] ?? null);
                $manual = ($record['validation']['method'] ?? '') === 'manual_browser' &&
                    !empty($record['validation']['optionsConfirmed']) && !empty($record['validation']['priceConfirmed']);
                if (!rp_valid_partner_short_url($record['shortenUrl'] ?? null)) $check = 'invalid_short_url';
                elseif (!rp_partner_option_matches($productId,$source)) $check = 'catalogue_selection_mismatch';
                elseif ($manual && in_array($check,array('missing_landing','used_context_review'),true)) $check = 'identifiers_match';
                if ($check === 'identifiers_match') { $audit['matched']++; continue; }
                $record['status'] = 'needs_review';
                $record['reason'] = $check;
                $record['updatedAt'] = gmdate('c',$clock());
                $audit['quarantined']++;
                $audit['review']++;
            }
            unset($record);
            if ($audit['quarantined']) {
                $cache['updatedAt'] = gmdate('c',$clock());
                rp_partner_atomic_json($file,$cache);
            }
            $report['audit'] = $audit;
            return $report;
        }
        if (!empty($options['revalidate'])) {
            $report['mode'] = 'revalidate';
            foreach ($cache['links'] as $productId => &$record) {
                if ($id !== null && $id !== $productId) continue;
                $source = $catalogue['products'][$productId]['sourceUrl'] ?? null;
                if (!$source || !is_array($record) || ($record['sourceHash'] ?? '') !== hash('sha256', $source) ||
                    !rp_valid_partner_short_url($record['shortenUrl'] ?? null)) continue;
                if (($record['validation']['method'] ?? '') === 'manual_browser') {
                    $report['ready']++;
                    continue;
                }
                $check = rp_partner_landing_check($source, $record['landingUrl'] ?? null);
                if (!rp_partner_option_matches($productId,$source)) $check = 'catalogue_selection_mismatch';
                $ready = $pilotVerified && $check === 'identifiers_match';
                $record['status'] = $ready ? 'ready' : 'needs_review';
                $record['reason'] = $check === 'identifiers_match' && !$pilotVerified ? 'pilot_browser_check' : $check;
                $record['validation'] = array('method' => 'landing_identifiers', 'identifiersPreserved' => $check === 'identifiers_match');
                $record['updatedAt'] = gmdate('c', $clock());
                $report[$ready ? 'ready' : 'needsReview']++;
            }
            unset($record);
            $cache['updatedAt'] = gmdate('c', $clock());
            rp_partner_atomic_json($file, $cache);
            return $report;
        }
        if (!$pilotVerified && $id === null) throw new RpPartnerFailure('pilot_required');
        $pending = rp_partner_candidates($catalogue, $cache, $id, !empty($options['retryReview']));
        // A previously reserved PC request may only settle the same unchanged source URL.
        $delivery = $options['desktopDelivery'] ?? null;
        $refreshId = $options['refreshId'] ?? null;
        // A delivery settles the exact reserved source and a refresh targets one ready link; neither is reordered.
        if ($id === null && $delivery === null && $refreshId === null && !empty($options['automatic'])) {
            $issue = rp_partner_issue_order($catalogue, $pending['urls'], $clock());
            $pending['urls'] = $issue['urls'];
            $report['deferredUrls'] = $issue['deferred'];
        }
        if ($refreshId !== null) {
            $source = $catalogue['products'][$refreshId]['sourceUrl'] ?? null;
            $record = $cache['links'][$refreshId] ?? null;
            if (!$source || ($record['status'] ?? '') !== 'ready' || ($record['validation']['method'] ?? '') === 'manual_browser' ||
                ($record['sourceHash'] ?? '') !== hash('sha256',$source)) return $report;
            $pending['urls'] = array($source=>array($refreshId));
        }
        if ($delivery !== null) $pending['urls'] = array_intersect_key($pending['urls'], array($delivery=>true));
        $report['pendingUrls'] = count($pending['urls']);
        $report['ready'] = $pending['ready'];
        $report['needsReview'] = $pending['review'];
        $report['invalid'] = $pending['invalid'];
        if (!$report['pendingUrls']) return $report;
        $access = getenv('COUPANG_PARTNERS_ACCESS_KEY');
        $secret = getenv('COUPANG_PARTNERS_SECRET_KEY');
        if (!$access || !$secret || preg_match('/[\r\n]/', $access . $secret)) throw new RpPartnerFailure('missing_credentials');
        $batchSize = $options['batchSize'] ?? 1;
        $maxCalls = $options['maxCalls'] ?? 1;
        if ($batchSize < 1 || $batchSize > 10 || $maxCalls < 1 || $maxCalls > RP_PARTNER_DEEPLINK_HOURLY_LIMIT) throw new RpPartnerFailure('invalid_options');
        $rateFile = $file . '.rate.json';
        if ($delivery === null && !empty($options['automatic'])) {
            $manual = rp_partner_rate($rateFile, $clock())['manual'] ?? array();
            foreach (array_keys($pending['urls']) as $source) {
                if (($manual[hash('sha256',$source)]['at'] ?? 0) > $clock()-900) unset($pending['urls'][$source]);
            }
        }
        foreach (array_chunk(array_keys($pending['urls']), $batchSize) as $urls) {
            if ($report['calls'] >= $maxCalls) { $report['status'] = 'max_calls_reached'; break; }
            $now = $clock();
            $rate = rp_partner_rate($rateFile,$now);
            if ($delivery === null) {
                rp_partner_reserve($rate,$now);
                rp_partner_atomic_json($rateFile, $rate);
            }
            $report['calls']++;
            try {
                $metadata = null;
                $rows = rp_partner_api($urls, $access, $secret, $transport, $fixedNow, $metadata);
                $report['httpStatus'] = $metadata['httpStatus'];
                $report['apiCode'] = $metadata['apiCode'];
            } catch (RpPartnerFailure $failure) {
                if ($refreshId !== null && $delivery !== null && $failure->getMessage() !== 'url_convert_failed') {
                    $cache['links'][$refreshId]['refreshAttemptAt'] = gmdate('c',$now);
                    rp_partner_atomic_json($file,$cache);
                }
                // Only an explicit conversion rejection for a single URL identifies the failed offer.
                if (!empty($options['automatic']) && count($urls) === 1 && $failure->getMessage() === 'url_convert_failed') {
                    $source = $urls[0];
                    foreach ($pending['urls'][$source] as $productId) {
                        $cache['links'][$productId] = array('status'=>'needs_review', 'reason'=>'url_convert_failed',
                            'sourceHash'=>hash('sha256', $source), 'updatedAt'=>gmdate('c', $now));
                    }
                    $cache['updatedAt'] = gmdate('c', $now);
                    rp_partner_atomic_json($file, $cache);
                }
                if (in_array($failure->httpStatus, array(401, 403, 429), true) || ($failure->apiCode !== null && $failure->getMessage() !== 'url_convert_failed') || $failure->retryAfter > 0) {
                    $rate['pausedUntil'] = $now + max(3600, min(86400, $failure->retryAfter));
                    rp_partner_atomic_json($rateFile, $rate);
                }
                throw $failure; // Never retry a rejected request in a loop.
            }
            $bySource = array();
            foreach ($rows as $row) {
                if (!is_array($row)) throw new RpPartnerFailure('invalid_api_response', 200, '0');
                $original = rp_clean_coupang_url($row['originalUrl'] ?? null);
                if (!$original || !in_array($original, $urls, true) || isset($bySource[$original])) {
                    throw new RpPartnerFailure('response_original_mismatch', 200, '0');
                }
                $bySource[$original] = $row;
            }
            if (count($bySource) !== count($urls)) throw new RpPartnerFailure('response_original_mismatch', 200, '0');
            foreach ($urls as $source) {
                $row = $bySource[$source];
                $short = rp_valid_partner_short_url($row['shortenUrl'] ?? null) ? $row['shortenUrl'] : null;
                $landing = isset($row['landingUrl']) && is_string($row['landingUrl']) &&
                    strlen($row['landingUrl']) <= 8192 && !preg_match('/[\x00-\x1F\x7F]/', $row['landingUrl']) ? $row['landingUrl'] : null;
                if (($short && (strpos($short, $access) !== false || strpos($short, $secret) !== false)) ||
                    ($landing && (strpos($landing, $access) !== false || strpos($landing, $secret) !== false))) {
                    throw new RpPartnerFailure('invalid_api_response', 200, '0');
                }
                $check = rp_partner_landing_check($source, $row['landingUrl'] ?? null);
                $ready = $short && $pilotVerified && $check === 'identifiers_match';
                $reason = !$short ? 'invalid_short_url' : ($check === 'identifiers_match' && !$pilotVerified ? 'pilot_browser_check' : $check);
                $record = array('sourceHash' => hash('sha256', $source), 'shortenUrl' => $short,
                    'landingUrl' => $landing, 'status' => $ready ? 'ready' : 'needs_review', 'reason' => $reason,
                    'validation' => array('method' => 'landing_identifiers', 'identifiersPreserved' => $check === 'identifiers_match'),
                    'updatedAt' => gmdate('c', $clock()));
                foreach ($pending['urls'][$source] as $productId) {
                    $offer = $record;
                    if (!empty($options['automatic']) && $ready) {
                        if (!rp_partner_option_matches($productId,$source)) {
                            $offer['status'] = 'needs_review';
                            $offer['reason'] = 'catalogue_selection_mismatch';
                        }
                    }
                    $cache['links'][$productId] = $offer;
                    $report[$offer['status'] === 'ready' ? 'ready' : 'needsReview']++;
                    $report['converted']++;
                }
            }
            $cache['updatedAt'] = gmdate('c', $clock());
            rp_partner_atomic_json($file, $cache);
        }
        return $report;
    } catch (RpPartnerFailure $failure) {
        $report['status'] = $failure->getMessage();
        $report['httpStatus'] = $failure->httpStatus ?: null;
        $report['apiCode'] = $failure->apiCode;
    } catch (Throwable $failure) {
        $report['status'] = 'local_data_error';
    } finally {
        if (is_resource($lock)) { flock($lock, LOCK_UN); fclose($lock); }
    }
    return $report;
}
