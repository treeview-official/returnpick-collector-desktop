<?php
if (realpath($_SERVER['SCRIPT_FILENAME'] ?? '') === __FILE__) { http_response_code(404); exit; }
require_once dirname(__DIR__) . '/partner_sync.php';

function rp_db_revision($source,$record) {
    return hash('sha256',$source . "\n" . json_encode($record,JSON_UNESCAPED_SLASHES));
}

function rp_db_links($config,$action,$input,$now) {
    $file = $config['partner_links_file'];
    $dir = dirname($file);
    $lock = null;
    try {
        if ($action !== 'download') {
            $lock = fopen($file.'.lock','c');
            if (!$lock || !flock($lock,LOCK_EX | LOCK_NB)) throw new RpPartnerFailure('sync_busy');
        }
        $catalogue = rp_partner_catalogue($config['catalogue_file']);
        if (!$catalogue['complete']) throw new RpPartnerFailure('incomplete_catalogue');
        $cache = rp_partner_json($file);
        if (!rp_partner_cache_valid($cache)) throw new RpPartnerFailure('invalid_cache');
        if ($action === 'download') {
            $rows = array();
            foreach ($catalogue['products'] as $id=>$product) {
                $source = $product['sourceUrl'];
                if (!$source) continue;
                $record = $cache['links'][$id] ?? null;
                $same = ($record['sourceHash'] ?? '') === hash('sha256',$source);
                $state = $same ? ($record['status'] ?? 'pending') : 'pending';
                $rows[] = array('id'=>(string)$id,'title'=>$product['title'],'source'=>$source,'market'=>$product['source'],
                    'status'=>$state,'protected'=>$same && ($record['validation']['method'] ?? '') === 'manual_browser',
                    'partner'=>$state === 'ready' ? ($record['shortenUrl'] ?? null) : null,'revision'=>rp_db_revision($source,$record));
            }
            return array('ok'=>true,'at'=>$now,'rows'=>$rows);
        }
        $id = $input['id'] ?? null;
        if (!rp_partner_id_valid($id)) throw new RpPartnerFailure('invalid_option');
        $source = $catalogue['products'][$id]['sourceUrl'] ?? null;
        if (!$source) throw new RpPartnerFailure('changed');
        $hash = hash('sha256',$source);
        $record = $cache['links'][$id] ?? null;
        $rateFile = $file.'.rate.json';
        $rate = rp_partner_rate($rateFile,$now);
        $ticket = $input['ticket'] ?? '';
        if ($action === 'upload' && $ticket && ($record['batchReceipt'] ?? '') === $ticket && ($record['sourceHash'] ?? '') === $hash)
            return array('ok'=>true,'status'=>'applied');
        if (($input['revision'] ?? '') !== rp_db_revision($source,$record)) throw new RpPartnerFailure('changed');
        if (($record['sourceHash'] ?? '') === $hash && ($record['validation']['method'] ?? '') === 'manual_browser') throw new RpPartnerFailure('protected');
        if (!rp_partner_pilot_valid($cache,$catalogue) || !rp_partner_option_matches($id,$source)) throw new RpPartnerFailure('option_unverified');
        $entry = $rate['manual'][$hash] ?? null;
        if ($action === 'reserve') {
            $state = rp_partner_json($dir.'/desktop-partner-state.json',true);
            if (($state['state'] ?? '') === 'blocked') throw new RpPartnerFailure('worker_blocked');
            $job = rp_partner_json($dir.'/pc-partner-job.json',true);
            if ((($job['source'] ?? '') === $source && $job['expires'] > $now) ||
                ($entry && $entry['at'] > $now-900)) throw new RpPartnerFailure('option_busy');
            rp_partner_reserve($rate,$now);
            $ticket = bin2hex(random_bytes(24));
            $rate['manual'][$hash] = array('at'=>$now,'ticket'=>$ticket,'id'=>$id);
            rp_partner_atomic_json($rateFile,$rate);
            return array('ok'=>true,'ticket'=>$ticket);
        }
        if (!$entry || $entry['id'] !== $id || $entry['ticket'] !== $ticket) throw new RpPartnerFailure('changed');
        if ($action === 'failure') {
            $rate['pausedUntil'] = max($rate['pausedUntil'],$now+max(3600,min(86400,(int)($input['retryAfter'] ?? 0))));
            unset($rate['manual'][$hash]);
            rp_partner_atomic_json($rateFile,$rate);
            return array('ok'=>true);
        }
        if ($action !== 'upload') throw new RpPartnerFailure('invalid_action');
        $row = $input['result'] ?? null;
        if (!is_array($row) || rp_clean_coupang_url($row['originalUrl'] ?? null) !== $source ||
            !rp_valid_partner_short_url($row['shortenUrl'] ?? null) ||
            rp_partner_landing_check($source,$row['landingUrl'] ?? null) !== 'identifiers_match') throw new RpPartnerFailure('option_unverified');
        $cache['updatedAt'] = gmdate('c',$now);
        $cache['links'][$id] = array('sourceHash'=>$hash,'shortenUrl'=>$row['shortenUrl'],'landingUrl'=>$row['landingUrl'],
            'status'=>'ready','reason'=>'identifiers_match','validation'=>array('method'=>'landing_identifiers','identifiersPreserved'=>true),
            'updatedAt'=>$cache['updatedAt'],'batchReceipt'=>$ticket);
        rp_partner_atomic_json($file,$cache);
        unset($rate['manual'][$hash]);
        rp_partner_atomic_json($rateFile,$rate);
        return array('ok'=>true,'status'=>'applied');
    } finally { if (is_resource($lock)) { flock($lock,LOCK_UN); fclose($lock); } }
}
