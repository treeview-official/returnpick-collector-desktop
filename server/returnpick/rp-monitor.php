<?php
// 감시: 수집기 신호가 끊기거나 업로드가 오래 없으면 텔레그램으로 알립니다. 10분마다 실행하세요.
//   호스팅 cron:  php /경로/project/returnpick/rp-monitor.php
//   외부 호출:    curl -H "Authorization: Bearer <admin_token>" https://todaykeywords.kr/project/returnpick/rp-monitor.php
declare(strict_types=1);
require __DIR__ . '/rp-lib.php';

if (PHP_SAPI !== 'cli') rp_require_token('admin');
$c = rp_config();
$pdo = rp_db();
$status = rp_status($pdo);
$problems = [];

$heartbeatLimit = (int)($c['heartbeat_stale_minutes'] ?? 20);
foreach ($status['heartbeats'] as $h) {
    $key = 'heartbeat_' . $h['agent'];
    if ($h['minutesAgo'] >= $heartbeatLimit) {
        $problems[] = $key;
        rp_alert($key, "🔌 수집기({$h['agent']}) 신호가 {$h['minutesAgo']}분째 없습니다.\nPC 전원·인터넷·앱 실행 상태를 확인해주세요.", 360);
    }
}

$ingestLimit = (int)($c['ingest_stale_minutes'] ?? 180);
foreach ($status['runs'] as $source => $run) {
    $key = 'ingest_stale_' . $source;
    if ($run && $run['minutesAgo'] >= $ingestLimit) {
        $problems[] = $key;
        rp_alert($key, '⏰ ' . RP_SOURCE_LABELS[$source] . " 업로드가 {$run['minutesAgo']}분째 없습니다.\n/run {$source} 로 다시 수집을 요청할 수 있습니다.", 360);
    }
}

$result = ['ok' => true, 'problems' => $problems, 'checkedAt' => $status['serverTime']];
if (PHP_SAPI === 'cli') { echo json_encode($result, JSON_UNESCAPED_UNICODE) . PHP_EOL; exit(0); }
rp_json(200, $result);
