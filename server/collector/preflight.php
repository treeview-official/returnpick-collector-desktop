<?php
if (realpath($_SERVER['SCRIPT_FILENAME'] ?? '')===__FILE__) { http_response_code(404); exit; }
require_once dirname(__DIR__).'/partner_sync.php';

function rp_preflight_batch($batch,$cache,$fresh) {
    $market=$batch['source'] ?? '';
    $data=$batch['data'] ?? null;
    $rows=$data['products'] ?? null;
    if (!in_array($market,array('returns','goldbox','specials','rocketfresh'),true) ||
        $fresh!==($market==='rocketfresh') || !is_array($rows) || !$rows ||
        count($rows)!==($data['productCount'] ?? null)) return false;
    foreach ($rows as $row) {
        $id=($market==='returns'?'':$market.':').implode(':',array($row['productId'] ?? '',$row['itemId'] ?? '',$row['vendorItemId'] ?? ''));
        $source=rp_clean_coupang_url($row['originalUrl'] ?? null);
        if (!$source || !rp_public_id_valid($id) || !rp_partner_option_matches($id,$source) ||
            ($market==='returns' && (rp_partner_offer_tokens($source)['landingType'] ?? '')!=='USED_DETAIL') ||
            !rp_ready_url($cache,$id,$source,$market==='returns'?rp_return_evidence($row,$id,time()):null)) return false;
    }
    return true;
}

function rp_preflight($file,$action,$input,$now) {
    if ($action==='index') {
        $cache=rp_partner_json($file);
        if (!rp_partner_cache_valid($cache)) throw new RpPartnerFailure('invalid_cache');
        $ready=array(); $review=array(); $options=array();
        foreach ($cache['links'] as $id=>$row) {
            if (($row['status'] ?? '')==='ready' && rp_valid_partner_short_url($row['shortenUrl'] ?? null)) $ready[$id][]=$row['sourceHash'];
            elseif (($row['reason'] ?? '')==='used_context_review') {
                $review[$id]=$row['sourceHash'];
                if (rp_option_candidate($cache,$id,$row)) $options[$id][]=$row['sourceHash'];
            }
        }
        foreach (($cache['preissued'] ?? array()) as $id=>$variants) foreach ($variants as $hash=>$row) {
            if (($row['status'] ?? '')==='ready' && rp_valid_partner_short_url($row['shortenUrl'] ?? null)) $ready[$id][]=$hash;
            elseif (rp_option_candidate($cache,$id,$row) && ($row['sourceHash']??'')===$hash) $options[$id][]=$hash;
        }
        return array('ok'=>true,'version'=>1,'ready'=>$ready,'review'=>$review,'options'=>$options);
    }
    $lock=fopen($file.'.lock','c');
    if (!$lock || !flock($lock,LOCK_EX|LOCK_NB)) throw new RpPartnerFailure('sync_busy');
    try {
        if ($action==='reserve' || $action==='pause') {
            $name=$file.'.rate.json';
            $rate=rp_partner_rate($name,$now);
            if ($action==='pause') {
                $rate['pausedUntil']=max($rate['pausedUntil'],$now+max(1,min(86400,(int)($input['seconds'] ?? 3600))));
            } else {
                $wait=rp_partner_wait_seconds($rate,$now);
                if ($wait>0) return array('ok'=>true,'wait'=>$wait);
                rp_partner_reserve($rate,$now);
            }
            rp_partner_atomic_json($name,$rate);
            return array('ok'=>true,'wait'=>0);
        }
        $rows=$input['rows'] ?? null;
        if ($action!=='commit' || !is_array($rows) || !$rows || count($rows)>10) throw new RpPartnerFailure('invalid_batch');
        $cache=rp_partner_json($file);
        if (!rp_partner_cache_valid($cache)) throw new RpPartnerFailure('invalid_cache');
        $accepted=array();
        foreach ($rows as $row) {
            $id=$row['id'] ?? '';
            $source=rp_clean_coupang_url($row['originalUrl'] ?? null);
            $landing=$row['landingUrl'] ?? null;
            if (!$source || !rp_public_id_valid($id) || !rp_partner_option_matches($id,$source) ||
                !is_string($landing) || strlen($landing)>8192 || !rp_valid_partner_short_url($row['shortenUrl'] ?? null)) continue;
            $option=rp_option_record($cache,$id,$source,$row,$now);
            if ($option && rp_return_evidence($row['offer']??null,$id,$now)!=='verified') continue;
            if (!$option && rp_partner_landing_check($source,$landing)!=='identifiers_match') continue;
            if (strpos($id,'rocketfresh:')===0 && !rp_fresh_option_url($row,array_slice(explode(':',$id),1))) continue;
            if (ctype_digit(substr($id,0,1)) && (rp_partner_offer_tokens($source)['landingType'] ?? '')!=='USED_DETAIL') continue;
            $accepted[]=$id;
            if (rp_ready_url($cache,$id,$source)) continue;
            $hash=hash('sha256',$source);
            $record=$option ?? array('sourceHash'=>$hash,'shortenUrl'=>$row['shortenUrl'],'landingUrl'=>$landing,
                'status'=>'ready','reason'=>'identifiers_match','updatedAt'=>gmdate('c',$now),
                'validation'=>array('method'=>'landing_identifiers','identifiersPreserved'=>true));
            $old=$cache['links'][$id] ?? null;
            // Keep a different, already published URL (especially manual validations) intact.
            if (($old['status'] ?? '')==='ready' && ($old['sourceHash'] ?? '')!==$hash)
                $cache['preissued'][$id][$hash]=$record;
            else $cache['links'][$id]=$record;
        }
        if ($accepted) {
            $cache['updatedAt']=gmdate('c',$now);
            if (strlen(json_encode($cache,JSON_UNESCAPED_UNICODE|JSON_UNESCAPED_SLASHES|JSON_PRETTY_PRINT))>31*1024*1024)
                throw new RpPartnerFailure('cache_capacity');
            rp_partner_atomic_json($file,$cache);
        }
        return array('ok'=>true,'accepted'=>$accepted);
    } finally { flock($lock,LOCK_UN); fclose($lock); }
}
