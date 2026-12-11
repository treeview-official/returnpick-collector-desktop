<?php
if (realpath($_SERVER['SCRIPT_FILENAME'] ?? '') === __FILE__) { http_response_code(404); exit; }
require_once dirname(__DIR__) . '/partner_sync.php';

function rp_db_revision($source,$record) {
    return hash('sha256',$source . "\n" . json_encode($record,JSON_UNESCAPED_SLASHES));
}


// Resolve the same effective link used by go.php, including Rocket Fresh aliases.
function rp_db_current($cache,$id,$product) {
    $url=rp_ready_url($cache,$id,$product['sourceUrl'],$product['offerCheck']??null);
    return $url ?? (isset($product['alias']) ? rp_ready_url($cache,$product['alias'],$product['sourceUrl']) : null);
}
// Space DB calls across upcoming releases in the rolling window. Other collection
// jobs can consume slots too, so recompute under the same lock on every reservation.
function rp_db_schedule($rate,$now) {
    $times=$rate['calls'];
    sort($times,SORT_NUMERIC);
    $remaining=max(0,RP_PARTNER_DEEPLINK_HOURLY_LIMIT-count($times));
    $next=$now+rp_partner_wait_seconds($rate,$now);
    if ($times) {
        $last=end($times);
        foreach ($times as $i=>$stamp) {
            // By this expiry there are at most remaining+i slots before the next one.
            $interval=(int)ceil(($stamp+3600-$last)/($remaining+$i+1));
            $next=max($next,$last+$interval);
        }
    }
    return array('remaining'=>$remaining,'limit'=>RP_PARTNER_DEEPLINK_HOURLY_LIMIT,
        'nextIn'=>$next-$now,'reason'=>$rate['pausedUntil']>$now?'cooldown':($remaining?'pace':'quota'));
}

function rp_db_group($file,$catalogue,$cache,$input,$now) {
    $rows=$input['rows'] ?? null;
    if (!is_array($rows) || !$rows || count($rows)>10) throw new RpPartnerFailure('invalid_batch');
    if (!rp_partner_pilot_valid($cache,$catalogue)) throw new RpPartnerFailure('worker_blocked');
    $dir=dirname($file);
    $state=rp_partner_json($dir.'/desktop-partner-state.json',true);
    if (($state['state'] ?? '')==='blocked') throw new RpPartnerFailure('worker_blocked');
    $job=rp_partner_json($dir.'/pc-partner-job.json',true);
    $rate=rp_partner_rate($file.'.rate.json',$now);
    $tickets=array(); $skip=array();
    foreach ($rows as $row) {
        $id=$row['id'] ?? null;
        if (!rp_public_id_valid($id)) throw new RpPartnerFailure('invalid_option');
        $p=$catalogue['products'][$id] ?? null;
        $source=$p['sourceUrl'] ?? null;
        $record=$cache['links'][$id] ?? null;
        if (!$source || ($row['revision'] ?? '')!==rp_db_revision($source,$record)) { $skip[$id]='changed'; continue; }
        if (rp_db_current($cache,$id,$p)) { $skip[$id]='already_ready'; continue; }
        if (rp_option_candidate($cache,$id,rp_offer_record($cache,$id,$source))) { $skip[$id]='offer_wait'; continue; }
        $hash=hash('sha256',$source);
        if (($record['sourceHash'] ?? '')===$hash && ($record['validation']['method'] ?? '')==='manual_browser') { $skip[$id]='protected'; continue; }
        if (!rp_partner_option_matches($id,$source)) { $skip[$id]='option_unverified'; continue; }
        $prior=$rate['manual'][$hash] ?? null;
        if (($job && $job['expires']>$now && $job['source']===$source) ||
            ($prior && $prior['at']>$now-900 && ($row['ticket'] ?? null)!==$prior['ticket'])) { $skip[$id]='option_busy';continue; }
        $ticket=bin2hex(random_bytes(24));
        $rate['manual'][$hash]=array('at'=>$now,'ticket'=>$ticket,'id'=>$id);
        $tickets[$id]=$ticket;
    }
    if ($tickets) {
        $quota=rp_db_schedule($rate,$now);
        $wait=($input['paced'] ?? false)===true?$quota['nextIn']:rp_partner_wait_seconds($rate,$now);
        if ($wait>0) return array('ok'=>true,'wait'=>$wait,'quota'=>$quota);
        rp_partner_reserve($rate,$now);
        rp_partner_atomic_json($file.'.rate.json',$rate);
    }
    return array('ok'=>true,'tickets'=>$tickets,'skip'=>$skip,'quota'=>rp_db_schedule($rate,$now));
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
        $fresh=rp_partner_json($config['catalogue_file'])['rocketfresh']['products'] ?? array();
        foreach ($fresh as $freshRow) {
            $freshId=$freshRow['id'] ?? null;
            if (!rp_fresh_id_valid($freshId) || !rp_fresh_row_valid($freshRow,$freshId)) continue;
            $catalogue['products'][$freshId]=array('sourceUrl'=>$freshRow['originalUrl'],'source'=>'rocketfresh',
                'title'=>$freshRow['title'] ?? '','alias'=>$freshRow['freshOriginId']);
        }
        if ($action==='reserveGroup') return rp_db_group($file,$catalogue,$cache,$input,$now);
        if ($action === 'download') {
            $rows = array();
            foreach ($catalogue['products'] as $id=>$product) {
                $source = $product['sourceUrl'];
                if (!$source) continue;
                $record = $cache['links'][$id] ?? null;
                $same = ($record['sourceHash'] ?? '') === hash('sha256',$source);
                $target=rp_db_current($cache,$id,$product);
                $state=$target?'ready':($same && ($record['status'] ?? '')==='needs_review'?'needs_review':'pending');
                $candidate=rp_option_candidate($cache,$id,rp_offer_record($cache,$id,$source)) && rp_option_source($id,$source);
                if ($candidate && !$target) $state='offer_wait';
                $rows[] = array('id'=>(string)$id,'title'=>$product['title'],'source'=>$source,'market'=>$product['source'],
                    'offerCheck'=>$product['offerCheck']??null,'optionLink'=>$candidate && $target!==null,
                    'status'=>$state,'protected'=>$same && ($record['validation']['method'] ?? '') === 'manual_browser',
                    'partner'=>$target,'revision'=>rp_db_revision($source,$record));
            }
            return array('ok'=>true,'at'=>$now,'rows'=>$rows);
        }
        $id = $input['id'] ?? null;
        if (!rp_public_id_valid($id)) throw new RpPartnerFailure('invalid_option');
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
        if (rp_db_current($cache,$id,$catalogue['products'][$id])) throw new RpPartnerFailure('already_ready');
        if (!rp_partner_pilot_valid($cache,$catalogue) || !rp_partner_option_matches($id,$source)) throw new RpPartnerFailure('option_unverified');
        $entry = $rate['manual'][$hash] ?? null;
        if ($action === 'reserve') {
            if (rp_option_candidate($cache,$id,rp_offer_record($cache,$id,$source))) throw new RpPartnerFailure('offer_wait');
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
            if (!empty($input['limited']) || !empty($input['retryAfter'])) {
                $rate['pausedUntil'] = max($rate['pausedUntil'],$now+min(86400,max(1,(int)(($input['retryAfter'] ?? 0) ?: 3600))));
            }
            unset($rate['manual'][$hash]);
            rp_partner_atomic_json($rateFile,$rate);
            return array('ok'=>true);
        }
        if ($action !== 'upload') throw new RpPartnerFailure('invalid_action');
        $row = $input['result'] ?? null;
        if (!is_array($row) || rp_clean_coupang_url($row['originalUrl'] ?? null) !== $source ||
            !rp_valid_partner_short_url($row['shortenUrl'] ?? null)) throw new RpPartnerFailure('option_unverified');
        $option=rp_option_record($cache,$id,$source,$row,$now);
        if ($option && ($catalogue['products'][$id]['offerCheck']??null)!=='verified') throw new RpPartnerFailure('offer_wait');
        if (!$option && rp_partner_landing_check($source,$row['landingUrl']??null)!=='identifiers_match')
            throw new RpPartnerFailure('option_unverified');
        $cache['updatedAt'] = gmdate('c',$now);
        $update = $option ?? array('sourceHash'=>$hash,'shortenUrl'=>$row['shortenUrl'],'landingUrl'=>$row['landingUrl'],
            'status'=>'ready','reason'=>'identifiers_match','validation'=>array('method'=>'landing_identifiers','identifiersPreserved'=>true),
            'updatedAt'=>$cache['updatedAt']);
        $update['batchReceipt']=$ticket;
        if (($record['status'] ?? '')==='ready' && ($record['sourceHash'] ?? '')!==$hash)
            $cache['preissued'][$id][$hash]=$update;
        else $cache['links'][$id]=$update;
        if (strlen(json_encode($cache,JSON_UNESCAPED_UNICODE|JSON_UNESCAPED_SLASHES|JSON_PRETTY_PRINT))>31*1024*1024)
            throw new RpPartnerFailure('cache_capacity');
        rp_partner_atomic_json($file,$cache);
        unset($rate['manual'][$hash]);
        rp_partner_atomic_json($rateFile,$rate);
        return array('ok'=>true,'status'=>'applied');
    } finally { if (is_resource($lock)) { flock($lock,LOCK_UN); fclose($lock); } }
}
