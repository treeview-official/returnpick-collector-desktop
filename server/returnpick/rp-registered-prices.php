<?php
// Opt-in, price-only adapter for the standalone PHP server. Never inserts a product or a collection run.
declare(strict_types=1);
require __DIR__ . '/rp-lib.php';
if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST') rp_json(405, ['ok'=>false, 'error'=>'POST only']);
rp_require_token('ingest');
if ((rp_config()['registered_price_checks'] ?? false) !== true) rp_json(422, ['ok'=>false,'error'=>'Price checks are not enabled']);
const PC_KIND = 'registered_price_check_v1';
const PC_FIELDS = ['listedPrice'=>'listed_price','listedOriginalPrice'=>'listed_original_price','usedLowestPrice'=>'used_lowest_price'];
function pc_invalid(): void { rp_json(422, ['ok'=>false,'error'=>'Invalid registered option check']); }
function pc_time($v): ?string {
    if (!is_string($v) || !preg_match('/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/D', $v)) return null;
    $s = rp_dt($v);
    return ($s !== null && substr($s,0,10) === substr($v,0,10)) ? $s : null;
}
function pc_option(array $p): ?array {
    $ids=[];
    foreach (['productId','itemId','vendorItemId'] as $name) {
        $v=$p[$name]??null;
        if ((!is_int($v) && !is_string($v)) || !preg_match('/^[1-9][0-9]{0,19}$/D',(string)$v)) return null;
        $ids[]=(string)$v;
    }
    $u=parse_url((string)($p['originalUrl']??''));
    if (!is_array($u) || ($u['scheme']??'')!=='https' || ($u['host']??'')!=='www.coupang.com' || isset($u['user']) || isset($u['pass']) || isset($u['port']) || ($u['path']??'')!=='/vp/products/'.$ids[0]) return null;
    $q=[];
    foreach (explode('&',$u['query']??'') as $kv) {
        $part=explode('=',$kv,2);$k=urldecode($part[0]);
        if (!in_array($k,['itemId','vendorItemId','landingType'],true)) continue;
        if (isset($q[$k])) return null;
        $q[$k]=urldecode($part[1]??'');
    }
    if (($q['itemId']??'')!==$ids[1] || ($q['vendorItemId']??'')!==$ids[2]) return null;
    return [implode(':',$ids),$q['landingType']??''];
}
$body=rp_read_json_body();$d=$body['data']??null;$src=$body['source']??'';
if (!is_array($d)||!in_array($src,RP_SOURCES,true)||($d['sourceKey']??null)!==$src||($d['checkKind']??'')!==PC_KIND||($d['status']??'')!=='partial'||($d['collectionComplete']??null)!==false||!is_array($d['products']??null)||($d['productCount']??null)!==count($d['products'])||$d['productCount']<1||$d['productCount']>8) pc_invalid();
$now=rp_now();$finish=pc_time($d['finishedAt']??null);$start=pc_time($d['startedAt']??null);
if (!$finish || !$start || $start>$finish || $finish>$now) pc_invalid();
$rows=[];
foreach ($d['products'] as $p) {
    if (!is_array($p)||!($opt=pc_option($p))||isset($rows[$opt[0]])||($p['sourceKey']??$src)!==$src) pc_invalid();
    $ck=$p['priceCheck']??[];$ts=pc_time($p['observedAt']??null);$prior=pc_time($ck['previousObservedAt']??null);
    if (($ck['kind']??'')!==PC_KIND || !in_array($ck['status']??'',['confirmed','changed'],true) || !$ts || !$prior || $prior>=$ts || $ts<$start || $ts>$finish || pc_time($ck['checkedAt']??null)!==$ts || !array_key_exists('previousListedPrice',$ck) || ($ck['previousListedPrice']!==null && (!is_int($ck['previousListedPrice']) || $ck['previousListedPrice']<=0))) pc_invalid();
    $fields=$ck['fields']??[];if (!is_array($fields) || (!in_array('listedPrice',$fields,true) && !($src==='returns' && in_array('usedLowestPrice',$fields,true)))) pc_invalid();
    $prices=[];
    foreach (PC_FIELDS as $name=>$col) {
        if (!in_array($name,$fields,true)) continue;
        $v=$p[$name]??null;if (!is_int($v)||$v<1||$v>2147483647||($name==='usedLowestPrice' && $src!=='returns')) pc_invalid();
        $prices[$name]=$v;
    }
    $pct=null;
    if (in_array('listedDiscountPercent',$fields,true)) { $pct=$p['listedDiscountPercent']??null;if (!is_int($pct)||$pct<0||$pct>100) pc_invalid(); }
    $rows[$opt[0]]=[$opt,$ts,$prior,$prices,$pct,$ck['previousListedPrice']];
}
$pdo=rp_db();$saved=0;$pdo->beginTransaction();
try {
    $sel=$pdo->prepare('SELECT product_id,item_id,vendor_item_id,listed_price,last_observed_at,data FROM rp_products WHERE source=? AND product_key=? AND active=1 FOR UPDATE');
    foreach ($rows as $key=>[$opt,$ts,$prior,$prices,$pct,$prevPrice]) {
        $sel->execute([$src,$key]);$old=$sel->fetch();
        if (!$old || $old['last_observed_at']!==$prior || ($old['listed_price']===null?null:(int)$old['listed_price'])!==$prevPrice || implode(':',[$old['product_id'],$old['item_id'],$old['vendor_item_id']])!==$key) continue;
        $row=json_decode($old['data'],true);
        if (!is_array($row) || pc_option($row)!==$opt) continue;
        // No known price is carried forward as though it was seen on this visit.
        foreach (PC_FIELDS as $name=>$col) if (($row[$name]??0)>0 && !isset($prices[$name])) continue 2;
        $assign=[];$vals=[];$priceChanged=false;
        foreach ($prices as $name=>$value) {
            if ($name!=='usedLowestPrice' && ($row[$name]??null)!==$value) $priceChanged=true;
            $row[$name]=$value;$assign[]=PC_FIELDS[$name].'=?';$vals[]=$value;
        }
        if ($pct!==null || $priceChanged) { $row['listedDiscountPercent']=$pct;$assign[]='listed_discount_percent=?';$vals[]=$pct; }
        $row['observedAt']=rp_iso($ts);$assign[]='last_observed_at=?';$vals[]=$ts;$assign[]='data=?';$vals[]=json_encode($row,JSON_THROW_ON_ERROR|JSON_UNESCAPED_UNICODE|JSON_UNESCAPED_SLASHES);
        $assign[]='updated_at=?';$vals[]=$now;array_push($vals,$src,$key,$prior);
        $upd=$pdo->prepare('UPDATE rp_products SET '.implode(',',$assign).' WHERE source=? AND product_key=? AND active=1 AND last_observed_at=?');
        $upd->execute($vals);$saved+=$upd->rowCount();
    }
    $pdo->commit();
} catch (Throwable $e) { if ($pdo->inTransaction()) $pdo->rollBack();rp_json(500,['ok'=>false,'error'=>'Price check transaction failed']); }
// Rebuild even on an idempotent retry after a cache-write failure, without touching source coverage.
rp_write_cache($pdo);
rp_json(200,['ok'=>true,'kind'=>PC_KIND,'source'=>$src,'saved'=>$saved,'reviewed'=>count($rows)]);
