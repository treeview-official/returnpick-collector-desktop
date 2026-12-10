<?php
// 집 PC 수집기 전용: 생존 신호 + 명령 받기 + 완료 보고 + 오류 이벤트.
// Authorization: Bearer <ingest_token>
//   POST ?action=poll   { agent, state }            → { commands: [{id, command, source}] }
//   POST ?action=ack    { agent, id, result }
//   POST ?action=event  { agent, level, message }   level=error 이면 텔레그램 알림
declare(strict_types=1);
require __DIR__ . '/rp-lib.php';

if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST') rp_json(405, ['ok' => false, 'error' => 'POST only']);
rp_require_token('ingest');
$body = rp_read_json_body();
$agent = rp_str($body['agent'] ?? null, 64) ?? 'collector';
$pdo = rp_db();
$now = rp_now();
$action = $_GET['action'] ?? '';

if ($action === 'poll') {
    $state = is_array($body['state'] ?? null) ? $body['state'] : [];
    $pdo->prepare('INSERT INTO rp_heartbeat (agent, last_seen_at, state) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE last_seen_at = VALUES(last_seen_at), state = VALUES(state)')
        ->execute([$agent, $now, json_encode($state, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE)]);
    rp_resolve('heartbeat_' . $agent, '✅ 수집기(' . $agent . ') 연결이 복구되었습니다.');
    // 아직 끝나지 않았고, 아무도 안 가져갔거나 10분 넘게 응답이 없는 명령을 다시 줍니다.
    $pdo->beginTransaction();
    $stmt = $pdo->prepare('SELECT id, command, source FROM rp_commands WHERE done_at IS NULL AND (picked_at IS NULL OR picked_at < ?) ORDER BY id LIMIT 5 FOR UPDATE');
    $stmt->execute([(new DateTimeImmutable('-10 minutes', new DateTimeZone('UTC')))->format('Y-m-d H:i:s.v')]);
    $commands = $stmt->fetchAll();
    if ($commands) {
        $ids = array_map(function ($c) { return (int)$c['id']; }, $commands);
        $pdo->prepare('UPDATE rp_commands SET picked_at = ? WHERE id IN (' . implode(',', $ids) . ')')->execute([$now]);
    }
    $pdo->commit();
    foreach ($commands as &$c) $c['id'] = (int)$c['id'];
    $priceCap = (rp_config()['registered_price_checks'] ?? false) === true && is_file(__DIR__ . '/rp-registered-prices.php');
    rp_json(200, ['ok' => true, 'serverTime' => rp_iso($now), 'commands' => $commands,
        'capabilities' => $priceCap ? ['registered_price_check_v1'] : []]);
}

if ($action === 'ack') {
    $id = (int)($body['id'] ?? 0);
    $result = rp_str(is_string($body['result'] ?? null) ? $body['result'] : json_encode($body['result'] ?? null, JSON_UNESCAPED_UNICODE), 2000);
    $pdo->prepare('UPDATE rp_commands SET done_at = ?, result = ? WHERE id = ?')->execute([$now, $result, $id]);
    rp_json(200, ['ok' => true]);
}

if ($action === 'event') {
    $level = in_array($body['level'] ?? '', ['info', 'warn', 'error'], true) ? $body['level'] : 'info';
    $message = rp_str($body['message'] ?? null, 2000) ?? '';
    if ($message === '') rp_json(400, ['ok' => false, 'error' => 'message 가 비었습니다.']);
    $pdo->prepare('INSERT INTO rp_events (agent, level, message, created_at) VALUES (?, ?, ?, ?)')->execute([$agent, $level, $message, $now]);
    if ($level === 'error') rp_alert('event_' . substr(sha1($agent . $message), 0, 16), "⚠️ 수집기($agent) 오류\n$message", 120);
    rp_json(200, ['ok' => true]);
}

rp_json(400, ['ok' => false, 'error' => 'action 은 poll / ack / event 입니다.']);
