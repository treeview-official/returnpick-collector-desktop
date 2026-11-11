<?php
// 관리자 / 클라우드 자동화용. Authorization: Bearer <admin_token>
//   GET  rp-admin.php                                  → 상태(JSON)
//   POST rp-admin.php { "command": "run_now", "source": "all" }   → 집 PC에 명령 등록
//        command: run_now | stop | flush_outbox,  source: returns | goldbox | specials | all (run_now 일 때)
//   POST rp-admin.php { "action": "rebuild_cache" }   → 표시용 JSON 다시 만들기
declare(strict_types=1);
require __DIR__ . '/rp-lib.php';

rp_require_token('admin');
$pdo = rp_db();
$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
if ($method === 'GET') rp_json(200, rp_status($pdo));
if ($method !== 'POST') rp_json(405, ['ok' => false, 'error' => 'GET 또는 POST']);

$body = rp_read_json_body();
if (($body['action'] ?? '') === 'rebuild_cache') rp_json(200, ['ok' => true, 'cacheBytes' => rp_write_cache($pdo)]);
try {
    $id = rp_enqueue($pdo, (string)($body['command'] ?? ''), isset($body['source']) ? (string)$body['source'] : null);
} catch (InvalidArgumentException $e) {
    rp_json(400, ['ok' => false, 'error' => $e->getMessage()]);
}
rp_json(200, ['ok' => true, 'id' => $id, 'note' => '수집기가 1분 안에 가져갑니다(PC와 앱이 켜져 있을 때).']);
