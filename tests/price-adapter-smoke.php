<?php
// Local-only integration test of the real endpoint and its SQL. No network, no production config.
declare(strict_types=1);
if (PHP_SAPI!=='cli') exit(1);
$entry=$argv[1]??(__DIR__.'/../server/returnpick/rp-registered-prices.php');
if (!extension_loaded('pdo_sqlite') || !is_file($entry)) {fwrite(STDERR,"PHP with pdo_sqlite and the price adapter are required\n");exit(2);}
$dir=sys_get_temp_dir().'/rp-adapter-test-'.bin2hex(random_bytes(8));mkdir($dir,0700);copy($entry,$dir.'/endpoint.php');
$shim=<<<'STUB'
<?php
const RP_SOURCES=['returns','goldbox','specials'];
function rp_require_token($k){if ($k!=='ingest')exit(4);}
function rp_read_json_body(){return json_decode(stream_get_contents(STDIN),true);}
function rp_config(){return ['registered_price_checks'=>true];}
function rp_now(){return '2025-07-12 19:30:00.000';}
function rp_dt($s){return (new DateTimeImmutable($s))->setTimezone(new DateTimeZone('UTC'))->format('Y-m-d H:i:s.v');}
function rp_iso($s){return (new DateTimeImmutable($s,new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');}
class FakeMysqlLock {public $pdo;function __construct(){ $this->pdo=new PDO('sqlite:'.__DIR__.'/test.sqlite',null,null,[PDO::ATTR_ERRMODE=>PDO::ERRMODE_EXCEPTION,PDO::ATTR_DEFAULT_FETCH_MODE=>PDO::FETCH_ASSOC]);}function prepare($q){ return $this->pdo->prepare(str_replace(' FOR UPDATE','',$q)); }function __call($n,$a){return $this->pdo->$n(...$a);} }
function rp_db(){return new FakeMysqlLock();}
function rp_write_cache($p){return 0;}
function rp_json($s,$d){echo json_encode([$s,$d]);exit;}
STUB;
file_put_contents($dir.'/rp-lib.php',$shim);file_put_contents($dir.'/invoke.php',"<?php \$_SERVER['REQUEST_METHOD']='POST';require __DIR__.'/endpoint.php';");
try {
 $db=new PDO('sqlite:'.$dir.'/test.sqlite',null,null,[PDO::ATTR_ERRMODE=>PDO::ERRMODE_EXCEPTION,PDO::ATTR_DEFAULT_FETCH_MODE=>PDO::FETCH_ASSOC]);
 $db->exec('CREATE TABLE rp_products(source TEXT,product_key TEXT,product_id TEXT,item_id TEXT,vendor_item_id TEXT,listed_price INTEGER, listed_original_price INTEGER,used_lowest_price INTEGER,listed_discount_percent INTEGER,last_observed_at TEXT,updated_at TEXT,active INTEGER,data TEXT,affiliate_url TEXT)');
 $orig='2025-07-12T19:00:00.000Z';$stamp='2025-07-12T19:25:30.000Z';$url='https://www.coupang.com/vp/products/11?itemId=22&vendorItemId=33';
 $row=['productId'=>'11','itemId'=>'22','vendorItemId'=>'33','originalUrl'=>$url,'title'=>'seed','listedPrice'=>10000,'listedOriginalPrice'=>18000,'listedDiscountPercent'=>44,'observedAt'=>$orig,'categories'=>['untouched'],'soldOut'=>false];
 $sql=$db->prepare('INSERT INTO rp_products VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)');foreach (['returns','goldbox'] as $market) $sql->execute([$market,'11:22:33','11','22','33',10000,18000,null,44,'2025-07-12 19:00:00.000',null,1,json_encode($row),'affiliate-sentinel']);
 $proof=['kind'=>'registered_price_check_v1','status'=>'changed','checkedAt'=>$stamp,'previousObservedAt'=>$orig,'previousListedPrice'=>10000,'fields'=>['listedPrice','listedOriginalPrice']];
 $p=array_merge($row,['listedPrice'=>9000,'observedAt'=>$stamp,'title'=>'must-not-replace','categories'=>['bad'],'soldOut'=>true,'affiliateUrl'=>'bad','priceCheck'=>$proof]);
 $batch=['source'=>'returns','data'=>['sourceKey'=>'returns','checkKind'=>'registered_price_check_v1','status'=>'partial','collectionComplete'=>false,'startedAt'=>'2025-07-12T19:25:00.000Z','finishedAt'=>$stamp,'productCount'=>1,'products'=>[$p]]];
 $calls=0;$run=function($b,$status,$saved=null)use($dir,&$calls) { $args=[PHP_BINARY,$dir.'/invoke.php'];$h=proc_open($args,[['pipe','r'],['pipe','w'],['pipe','w']],$pipes);fwrite($pipes[0],json_encode($b));fclose($pipes[0]);$out=stream_get_contents($pipes[1]);$err=stream_get_contents($pipes[2]);fclose($pipes[1]);fclose($pipes[2]);$rc=proc_close($h);$j=json_decode($out,true);++$calls;if($rc!==0||($j[0]??null)!==$status||($saved!==null && ($j[1]['saved']??null)!==$saved))throw new RuntimeException('case '.$calls.' failed: '.($j[0]??'no reply').' '.substr($err,0,120));};
 $b=$batch;$b['data']['collectionComplete']=true;$run($b,422);
 $b=$batch;$b['data']['finishedAt']='2099-07-12T19:25:30.000Z';$run($b,422);
 $b=$batch;$b['data']['productCount']=2;$b['data']['products'][]=$p;$run($b,422);
 $b=$batch;$b['data']['products'][0]['listedPrice']=0;$run($b,422);
 $b=$batch;$b['data']['products'][0]['listedPrice']='9,000';$run($b,422);
 $b=$batch;$b['data']['products'][0]['originalUrl'].='&itemId=22';$run($b,422);
 $b=$batch;$b['data']['products'][0]['priceCheck']['fields']=['listedPrice'];$run($b,200,0);
 $b=$batch;$b['data']['products'][0]['priceCheck']['previousListedPrice']=111;$run($b,200,0);
 $b=$batch;$b['data']['products'][0]['priceCheck']['previousObservedAt']='2025-07-12T18:00:00.000Z';$run($b,200,0);
 $b=$batch;$b['data']['products'][0]['vendorItemId']='34';$b['data']['products'][0]['originalUrl']=str_replace('=33','=34',$url);$run($b,200,0);
 $b=$batch;$b['source']='specials';$b['data']['sourceKey']='specials';$run($b,200,0);
 $run($batch,200,1);$run($batch,200,0);
 $r=$db->query("SELECT * FROM rp_products WHERE source='returns'")->fetch();$j=json_decode($r['data'],true);
 if ((int)$r['listed_price']!==9000 || $r['affiliate_url']!=='affiliate-sentinel' || $r['listed_discount_percent']!==null || $r['last_observed_at']!=='2025-07-12 19:25:30.000' || $j['title']!=='seed' || $j['categories']!==['untouched'] || $j['soldOut']!==false || $j['originalUrl']!==$url || $j['observedAt']!==$stamp || isset($j['priceCheck']) || (int)$db->query("SELECT listed_price FROM rp_products WHERE source='goldbox'")->fetchColumn()!==10000 || (int)$db->query('SELECT count(*) FROM rp_products')->fetchColumn()!==2) throw new RuntimeException('existing row or market isolation failed');
 echo 'PASS: '.$calls." endpoint cases; preserved stored fields, exact option/market and replay.\n";
} finally {unset($db,$sql);foreach(glob($dir.'/*') as $f) @unlink($f);@rmdir($dir);}
