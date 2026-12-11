<?php
require_once dirname(__DIR__).'/server/collector/preflight.php';
require_once dirname(__DIR__).'/server/collector/db-links.php';
function check156($v,$want) { if ($v!==$want) throw new Exception('check failed: '.json_encode($v)); }
$dir=sys_get_temp_dir().'/rp-offer-'.bin2hex(random_bytes(6));
mkdir($dir,0700);
try {
    $file=$dir.'/links'; $cat=$dir.'/catalogue'; $now=time();
    $config=['partner_links_file'=>$file,'catalogue_file'=>$cat];
    $source='https://www.coupang.com/vp/products/1?itemId=2&vendorItemId=3&landingType=USED_DETAIL';
    $landing='https://link.coupang.com/re/AFFSDP?pageKey=1&itemId=2&vendorItemId=3&lptag=fixture&traceid=xyz';
    $id='1:2:3'; $short='https://link.coupang.com/a/fixture';
    $pilot=str_replace('products/1','products/9',$source);
    $ph=hash('sha256',$pilot);
    $cache=['version'=>1,'pilotValidation'=>['id'=>'9:2:3','sourceHash'=>$ph],
        'links'=>['9:2:3'=>['sourceHash'=>$ph,'status'=>'ready','shortenUrl'=>'https://link.coupang.com/a/pilot',
            'landingUrl'=>str_replace('pageKey=1','pageKey=9',$landing),
            'validation'=>['method'=>'manual_browser','optionsConfirmed'=>true,'priceConfirmed'=>true]]]];
    $offer=['id'=>$id,'productId'=>'1','itemId'=>'2','vendorItemId'=>'3','originalUrl'=>$source,
        'conditionLabels'=>['새 상품','반품 - 최상'],'usedOfferSummary'=>'새 상품, 반품 - 최상 (2)최저12,300원',
        'usedLowestPrice'=>12300,'displayedOfferCount'=>2,'observedAt'=>gmdate('c',$now)];
    $put=function($r) use($cat,$pilot){rp_partner_atomic_json($cat,['complete'=>true,
        'products'=>[$r,['id'=>'9:2:3','originalUrl'=>$pilot]]]);};
    $put($offer);
    $reply=['id'=>$id,'originalUrl'=>$source,'landingUrl'=>$landing,'shortenUrl'=>$short,'offer'=>$offer];
    rp_partner_atomic_json($file,$cache);
    foreach ([$landing.'&itemId=2',$landing.'&landingType=NEW',$landing.'&url=other',
        str_replace('fixture','other',$landing),str_replace('vendorItemId=3','vendorItemId=4',$landing),
        str_replace('pageKey=1','pageKey=5',$landing),str_replace('link.coupang.com','wrong.example',$landing)] as $url) {
        check156(rp_preflight($file,'commit',['rows'=>[['landingUrl'=>$url]+$reply]],$now)['accepted'],[]);
    }
    check156(rp_preflight($file,'commit',['rows'=>[$reply]],$now)['accepted'],[$id]);
    check156(rp_preflight($file,'index',[],$now)['options'][$id],[hash('sha256',$source)]);
    check156(rp_partner_target($id,$cat,$file)['url'],$short);
    $saved=rp_partner_json($file);
    check156(rp_ready_url($saved,$id,$source),null);
    check156(rp_ready_url($saved,$id,$source.'&sourceType=x','verified'),null);
    $download=function() use($config,$now){return rp_db_links($config,'download',[],$now)['rows'][0];};
    check156($download()['optionLink'],true);
    foreach (['usedLowestPrice'=>999,'conditionLabels'=>['새 상품'],'observedAt'=>gmdate('c',$now-259201),
        'soldOut'=>true,'displayedOfferCount'=>0,'vendorItemId'=>'7','priceCheck'=>['fields'=>['listedPrice']]] as $field=>$value) {
        $changed=[$field=>$value]+$offer;
        $put($changed);
        check156(rp_partner_target($id,$cat,$file)['url'],$source);
        check156($download()['status'],'offer_wait');
        check156(rp_preflight_batch(['source'=>'returns','data'=>['productCount'=>1,'products'=>[$changed]]],$saved,false),false);
        check156(rp_db_links($config,'reserveGroup',['rows'=>[$download()]],$now)['skip'][$id],'offer_wait');
    }
    check156(file_exists($file.'.rate.json'),false);
    $put($offer);
    check156(rp_partner_target($id,$cat,$file)['url'],$short);
    check156(rp_preflight_batch(['source'=>'returns','data'=>['productCount'=>1,'products'=>[$offer]]],$saved,false),true);
    rp_partner_atomic_json($file,$cache);
    $row=$download();
    $ticket=rp_db_links($config,'reserveGroup',['rows'=>[$row]],$now)['tickets'][$id];
    $upload=['id'=>$id,'ticket'=>$ticket,'revision'=>$row['revision'],'result'=>$reply];
    $put(['soldOut'=>true]+$offer);
    try {rp_db_links($config,'upload',$upload,$now); throw new Exception('stale upload');}
    catch(RpPartnerFailure $e){check156($e->getMessage(),'offer_wait');}
    $put($offer);
    check156(rp_db_links($config,'upload',$upload,$now)['status'],'applied');
    check156($download()['optionLink'],true);
    check156(rp_partner_target($id,$cat,$file)['url'],$short);
    echo "Return option gate, cache, stale fallback, preflight and DB: passed\n";
} finally {
    foreach (glob($dir.'/*') as $path) unlink($path);
    rmdir($dir);
}
