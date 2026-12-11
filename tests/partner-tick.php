<?php
require dirname(__DIR__) . '/server/collector/partner-tick.php';
require_once dirname(__DIR__) . '/server/collector/db-links.php';
require_once dirname(__DIR__) . '/server/collector/preflight.php';
function expect_value($wanted, $actual) {
    if ($wanted !== $actual) throw new RuntimeException('Unexpected result: ' . json_encode($actual));
}
$dir = sys_get_temp_dir() . '/rp-tick-' . bin2hex(random_bytes(8));
mkdir($dir, 0700);
try {
    $config = array('catalogue_file'=>$dir . '/catalogue', 'partner_links_file'=>$dir . '/links');
    $catalogue = array('complete'=>true, 'products'=>array());
    foreach (array(1,2,3) as $n) {
        $catalogue['products'][] = array('id'=>"$n:10:20", 'originalUrl'=>"https://www.coupang.com/vp/products/$n?itemId=10&vendorItemId=20");
    }
    rp_partner_atomic_json($config['catalogue_file'], $catalogue);
    $id = '1:10:20';
    $hash = hash('sha256', $catalogue['products'][0]['originalUrl']);
    rp_partner_atomic_json($config['partner_links_file'], array('version'=>1,
        'pilotValidation'=>array('id'=>$id,'sourceHash'=>$hash), 'links'=>array($id=>array('sourceHash'=>$hash,
            'status'=>'ready','shortenUrl'=>'https://link.coupang.com/a/pilot','validation'=>array('method'=>'manual_browser','optionsConfirmed'=>true,'priceConfirmed'=>true)))));
    putenv('COUPANG_PARTNERS_ACCESS_KEY=fixture-access');
    putenv('COUPANG_PARTNERS_SECRET_KEY=fixture-secret');
    $calls = 0;
    $api = function($body) use (&$calls) {
        $calls++;
        $urls = json_decode($body, true)['coupangUrls'];
        expect_value(1, count($urls));
        $response = array('rCode'=>'0','data'=>array(array('originalUrl'=>$urls[0],'landingUrl'=>$urls[0],'shortenUrl'=>'https://link.coupang.com/a/sample')));
        if ($calls === 1) $response = array('rCode'=>'400', 'rMessage'=>'url convert failed');
        if ($calls === 3) $response = array('rCode'=>'400', 'rMessage'=>'unspecified');
        return array('status'=>200,'body'=>$response);
    };
    $now = time();
    expect_value('pending',rp_partner_tick($config,false,$api,$now));
    expect_value('idle',rp_partner_tick($config,false,$api,$now+10));
    expect_value(2,$calls);
    expect_value('idle',rp_partner_tick($config,false,$api,$now+3601));
    $stats = rp_partner_json($dir . '/desktop-partner-state.json');
    expect_value(2,$stats['ready']);
    expect_value(1,$stats['review']);
    $catalogue['products'][2]['listedPrice'] = 2000;
    rp_partner_atomic_json($config['catalogue_file'],$catalogue);
    expect_value('idle',rp_partner_tick($config,false,$api,$now+3610));
    expect_value(2,$calls);
    $catalogue['products'][2]['originalUrl'] .= '&sourceType=changed';
    rp_partner_atomic_json($config['catalogue_file'],$catalogue);
    expect_value('blocked',rp_partner_tick($config,false,$api,$now+7202));
    expect_value('blocked',rp_partner_tick($config,false,$api,$now+14400));
    expect_value(3,$calls);
    expect_value('idle',rp_partner_tick($config,true,$api,$now+14401));
    // The production branch never issues from the NAS. Reserve, lease to exactly one
    // PC, accept an idempotent reply, then verify before publishing.
    $catalogue['products'][2]['originalUrl'] .= '&fresh=1';
    rp_partner_atomic_json($config['catalogue_file'],$catalogue);
    $then = $now+18010;
    expect_value('pc_offline',rp_partner_tick($config,false,null,$then));
    touch($dir.'/pc-partner-online',$then);
    expect_value('awaiting_pc',rp_partner_tick($config,false,null,$then));
    $job = rp_pc_relay($dir,'claim',array(),$then)['job'];
    expect_value($catalogue['products'][2]['originalUrl'],$job['source']);
    expect_value(null,rp_pc_relay($dir,'claim',array(),$then)['job']);
    $answer = $job + array('response'=>$api(json_encode(array('coupangUrls'=>array($job['source'])))));
    expect_value(true,rp_pc_relay($dir,'finish',$answer,$then)['ok']);
    expect_value(true,rp_pc_relay($dir,'finish',$answer,$then)['ok']);
    touch($dir.'/pc-partner-online',$then);
    expect_value('idle',rp_partner_tick($config,false,null,$then+1));
    expect_value('ready',rp_partner_json($config['partner_links_file'])['links']['3:10:20']['status']);
    $later = $then+8*86400;
    touch($dir.'/pc-partner-online',$later);
    expect_value('awaiting_pc',rp_partner_tick($config,false,null,$later));
    $oldJob = rp_pc_relay($dir,'claim',array(),$later)['job'];
    expect_value($job['source'],$oldJob['source']);
    $replacement = $api(json_encode(array('coupangUrls'=>array($oldJob['source']))));
    $replacement['body']['data'][0]['shortenUrl']='https://link.coupang.com/a/fresh';
    rp_pc_relay($dir,'finish',$oldJob+array('response'=>$replacement),$later);
    touch($dir.'/pc-partner-online',$later);
    expect_value('idle',rp_partner_tick($config,false,null,$later+1));
    expect_value('https://link.coupang.com/a/fresh',rp_partner_target('3:10:20',$config['catalogue_file'],$config['partner_links_file'])['url']);
    $cache=rp_partner_json($config['partner_links_file']);
    $cache['links']['3:10:20']['landingUrl']='https://www.coupang.com/vp/products/3?itemId=10&vendorItemId=222';
    rp_partner_atomic_json($config['partner_links_file'],$cache);
    $audit=rp_partner_sync($config,array('auditExisting'=>true))['audit'];
    expect_value(3,$audit['checked']);
    expect_value(1,$audit['quarantined']);
    expect_value(1,$audit['matched']);
    expect_value(2,$audit['review']);
    expect_value($job['source'],rp_partner_target('3:10:20',$config['catalogue_file'],$config['partner_links_file'])['url']);
    expect_value(0,rp_partner_sync($config,array('auditExisting'=>true))['audit']['quarantined']);
    $snapshot=rp_db_links($config,'download',array(),$later+2);
    $option=$snapshot['rows'][2];
    $oldRevision=array('id'=>$option['id'],'revision'=>$option['revision']);
    $ticket=rp_db_links($config,'reserve',$oldRevision,$later+3)['ticket'];
    $upload=$oldRevision+array('ticket'=>$ticket,'result'=>array('originalUrl'=>$option['source'],'landingUrl'=>$option['source'],'shortenUrl'=>'https://link.coupang.com/a/batch'));
    $wrong=$upload; $wrong['result']['landingUrl'].='&itemId=12';
    try { rp_db_links($config,'upload',$wrong,$later+4); throw new RuntimeException('wrong option accepted'); }
    catch(RpPartnerFailure $e) {expect_value('option_unverified',$e->getMessage());}
    expect_value('applied',rp_db_links($config,'upload',$upload,$later+4)['status']);
    expect_value('applied',rp_db_links($config,'upload',$upload,$later+5)['status']);
    expect_value($upload['result']['shortenUrl'],rp_partner_target($option['id'],$config['catalogue_file'],$config['partner_links_file'])['url']);
    try {rp_db_links($config,'reserve',$oldRevision,$later+6);throw new RuntimeException('stale revision accepted');}
    catch(RpPartnerFailure $e) {expect_value('changed',$e->getMessage());}
    $mixed=rp_db_links($config,'download',array(),$later+7)['rows'];
    // Existing calls survive the change of limit. Collection and DB work share one window.
    $file=$config['partner_links_file'];
    $rateFile=$file.'.rate.json';
    $t=$later+8;
    $idle=array('calls'=>array(),'pausedUntil'=>0);
    expect_value(0,rp_db_schedule($idle,$t)['nextIn']);
    $burst=array('calls'=>array_fill(0,60,$t),'pausedUntil'=>0);
    expect_value(88,rp_db_schedule($burst,$t)['nextIn']);
    expect_value(40,rp_db_schedule($burst,$t)['remaining']);
    expect_value(0,rp_db_schedule($burst,$t+88)['nextIn']);
    // Spread a full hour over 100 calls, then release one slot at a time.
    for ($i=0;$i<200;$i++) {
        $at=$t+36*$i;
        $idle['calls']=array_values(array_filter($idle['calls'],function($s) use ($at){return $s>$at-3600;}));
        expect_value(0,rp_db_schedule($idle,$at)['nextIn']);
        rp_partner_reserve($idle,$at);
        expect_value(36,rp_db_schedule($idle,$at)['nextIn']);
    }
    rp_partner_atomic_json($rateFile,$burst+array('version'=>1));
    $spaced=rp_db_links($config,'reserveGroup',array('rows'=>array($mixed[1]),'paced'=>true),$t+8);
    expect_value(80,$spaced['wait']);
    expect_value(60,count(rp_partner_json($rateFile)['calls']));
    expect_value(false,isset(rp_partner_json($rateFile)['manual']));
    $callsInWindow=array_merge(array($t-3590),array_fill(0,59,$t-100));
    rp_partner_atomic_json($rateFile,array('version'=>1,'calls'=>$callsInWindow,'pausedUntil'=>0));
    for ($i=61;$i<=99;$i++) expect_value(0,rp_preflight($file,'reserve',array(),$t)['wait']);
    $group=rp_db_links($config,'reserveGroup',array('rows'=>array($mixed[0],$mixed[1],$mixed[2])),$later+8);
    expect_value('already_ready',$group['skip'][$mixed[0]['id']]);
    expect_value('already_ready',$group['skip'][$mixed[2]['id']]);
    expect_value(1,count($group['tickets']));
    expect_value(48,strlen($group['tickets'][$mixed[1]['id']]));
    expect_value(100,count(rp_partner_json($rateFile)['calls']));
    $again=$mixed[1]+array('ticket'=>$group['tickets'][$mixed[1]['id']]);
    expect_value(10,rp_db_links($config,'reserveGroup',array('rows'=>array($again)),$t)['wait']);
    expect_value(9,rp_preflight($file,'reserve',array(),$t+1)['wait']);
    $rate=rp_partner_rate($rateFile,$t+1);
    try {rp_partner_reserve($rate,$t+1);throw new RuntimeException('101st request allowed');}
    catch (RpPartnerFailure $e) {expect_value('hourly_budget_exhausted',$e->getMessage());}
    expect_value(0,rp_preflight($file,'reserve',array(),$t+10)['wait']);
    expect_value(100,count(rp_partner_json($rateFile)['calls']));
    rp_preflight($file,'pause',array('seconds'=>4000),$t+11);
    expect_value(3999,rp_preflight($file,'reserve',array(),$t+12)['wait']);
    expect_value(3999,rp_db_links($config,'reserveGroup',array('rows'=>array($again)),$t+12)['wait']);
    echo "Partner queue and DB link updates: passed\n";
} finally {
    foreach (glob($dir . '/*') as $file) unlink($file);
    rmdir($dir);
}
