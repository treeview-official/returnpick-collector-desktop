<?php
// ReturnPick 서버 공통 함수. 직접 호출하지 않습니다. PHP 7.4 이상.
declare(strict_types=1);

if (basename($_SERVER['SCRIPT_FILENAME'] ?? '') === basename(__FILE__)) { http_response_code(404); exit; }

const RP_SOURCES = ['returns', 'goldbox', 'specials'];
const RP_SOURCE_LABELS = ['returns' => '반품마켓', 'goldbox' => '골드박스', 'specials' => '판매자특가'];
const RP_COMMANDS = ['run_now', 'stop', 'flush_outbox'];

function rp_config(): array {
    static $config = null;
    if ($config === null) {
        $file = __DIR__ . '/rp-config.php';
        if (!is_file($file)) rp_json(500, ['ok' => false, 'error' => 'rp-config.php 가 없습니다. rp-config.sample.php 를 복사해 설정하세요.']);
        $config = require $file;
    }
    return $config;
}

function rp_db(): PDO {
    static $pdo = null;
    if ($pdo === null) {
        $c = rp_config();
        $pdo = new PDO($c['db_dsn'], $c['db_user'], $c['db_pass'], [
            PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
            PDO::ATTR_EMULATE_PREPARES => false,
        ]);
        $pdo->exec("SET time_zone = '+00:00'");
    }
    return $pdo;
}

function rp_json(int $status, $data): void {
    http_response_code($status);
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store');
    echo json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE);
    exit;
}

// Authorization: Bearer 가 호스팅에서 제거되는 경우가 있어 X-RP-Token 도 받습니다.
function rp_request_token(): string {
    $header = $_SERVER['HTTP_AUTHORIZATION'] ?? $_SERVER['REDIRECT_HTTP_AUTHORIZATION'] ?? '';
    if ($header === '' && function_exists('getallheaders')) {
        foreach (getallheaders() as $name => $value) if (strcasecmp($name, 'Authorization') === 0) $header = $value;
    }
    if (preg_match('/^Bearer\s+(\S+)$/i', $header, $m)) return $m[1];
    return (string)($_SERVER['HTTP_X_RP_TOKEN'] ?? '');
}

function rp_require_token(string $kind): void {
    $expected = (string)(rp_config()[$kind . '_token'] ?? '');
    if (strlen($expected) < 24 || strpos($expected, 'CHANGE_ME') === 0) rp_json(500, ['ok' => false, 'error' => $kind . '_token 을 설정하세요.']);
    if (!hash_equals($expected, rp_request_token())) rp_json(401, ['ok' => false, 'error' => 'unauthorized']);
}

function rp_now(): string {
    return (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d H:i:s.v');
}

// ISO 8601 → DB DATETIME(3) (UTC). 잘못된 값은 null.
function rp_dt($iso): ?string {
    if (!is_string($iso) || $iso === '') return null;
    try { return (new DateTimeImmutable($iso))->setTimezone(new DateTimeZone('UTC'))->format('Y-m-d H:i:s.v'); }
    catch (Exception $e) { return null; }
}

function rp_iso(?string $db): ?string {
    if ($db === null || $db === '') return null;
    return (new DateTimeImmutable($db, new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
}

function rp_read_json_body(): array {
    $raw = file_get_contents('php://input');
    if ($raw === false) $raw = '';
    $encoding = strtolower((string)($_SERVER['HTTP_CONTENT_ENCODING'] ?? ''));
    if ($encoding === 'gzip' || (strlen($raw) > 2 && substr($raw, 0, 2) === "\x1f\x8b")) {
        $limit = (int)(rp_config()['max_payload_bytes'] ?? 40 * 1024 * 1024);
        $raw = @gzdecode($raw, $limit);
        if ($raw === false) rp_json(400, ['ok' => false, 'error' => 'gzip 해제 실패 또는 크기 초과']);
    }
    $data = json_decode($raw, true);
    if (!is_array($data)) rp_json(400, ['ok' => false, 'error' => 'JSON 형식이 아닙니다.']);
    return $data;
}

function rp_product_key(array $p): string {
    if (!empty($p['vendorItemId'])) return ($p['productId'] ?? '') . ':' . ($p['itemId'] ?? '') . ':' . $p['vendorItemId'];
    $url = parse_url((string)($p['originalUrl'] ?? ''));
    parse_str($url['query'] ?? '', $q);
    return ($url['path'] ?? '') . ':' . ($q['itemId'] ?? '') . ':' . ($q['vendorItemId'] ?? '');
}

function rp_int($v): ?int {
    if ($v === null || $v === '' || !is_numeric($v)) return null;
    return (int)round((float)$v);
}

function rp_str($v, int $max): ?string {
    if (!is_string($v) || $v === '') return null;
    return mb_substr($v, 0, $max, 'UTF-8');
}

// ---------- 텔레그램 알림 ----------
function rp_telegram(string $text, ?string $chatId = null): bool {
    $c = rp_config();
    $token = (string)($c['telegram_bot_token'] ?? '');
    $chat = $chatId ?? (string)($c['telegram_chat_id'] ?? '');
    if ($token === '' || $chat === '') return false;
    $body = http_build_query(['chat_id' => $chat, 'text' => mb_substr($text, 0, 3800, 'UTF-8'), 'disable_web_page_preview' => 'true']);
    $ctx = stream_context_create(['http' => ['method' => 'POST', 'timeout' => 8, 'ignore_errors' => true,
        'header' => "Content-Type: application/x-www-form-urlencoded\r\n", 'content' => $body]]);
    $result = @file_get_contents('https://api.telegram.org/bot' . $token . '/sendMessage', false, $ctx);
    return $result !== false && strpos($result, '"ok":true') !== false;
}

// 같은 alert_key 는 해결(resolve)되기 전까지 cooldown 동안 한 번만 보냅니다.
function rp_alert(string $key, string $text, int $cooldownMinutes = 360): void {
    $pdo = rp_db();
    $row = $pdo->prepare('SELECT sent_at, resolved FROM rp_alerts WHERE alert_key = ?');
    $row->execute([$key]);
    $existing = $row->fetch();
    if ($existing && !(int)$existing['resolved'] && strtotime($existing['sent_at'] . ' UTC') > time() - $cooldownMinutes * 60) return;
    rp_telegram($text);
    $pdo->prepare('INSERT INTO rp_alerts (alert_key, sent_at, resolved) VALUES (?, ?, 0) ON DUPLICATE KEY UPDATE sent_at = VALUES(sent_at), resolved = 0')
        ->execute([$key, rp_now()]);
}

function rp_resolve(string $key, ?string $text = null): void {
    $pdo = rp_db();
    $stmt = $pdo->prepare('UPDATE rp_alerts SET resolved = 1 WHERE alert_key = ? AND resolved = 0');
    $stmt->execute([$key]);
    if ($stmt->rowCount() && $text !== null) rp_telegram($text);
}

// ---------- 표시 페이지용 카탈로그 ----------
function rp_source_block(PDO $pdo, string $source): array {
    $run = $pdo->prepare('SELECT * FROM rp_runs WHERE source = ? ORDER BY started_at DESC, received_at DESC LIMIT 1');
    $run->execute([$source]);
    $run = $run->fetch() ?: null;
    $meta = $run ? (json_decode((string)$run['meta'], true) ?: []) : [];
    $coverage = $meta['coverage'] ?? [];
    $categoryNames = [];
    $sectionNames = [];
    foreach (($coverage['categories'] ?? []) as $category) {
        if (!is_array($category) || empty($category['name'])) continue;
        $categoryNames[] = $category['name'];
        if (!empty($category['id'])) $sectionNames[$category['id']] = $category['name'];
    }
    $carouselPages = 0;
    foreach (($coverage['carousels'] ?? []) as $carousel) $carouselPages += (int)($carousel['total'] ?? 0);

    $stmt = $pdo->prepare('SELECT product_key, affiliate_url, data FROM rp_products WHERE source = ? AND active = 1 ORDER BY sort_order, product_key');
    $stmt->execute([$source]);
    $products = [];
    $hasAffiliate = false;
    foreach ($stmt as $row) {
        $p = json_decode($row['data'], true);
        if (!is_array($p)) continue;
        $p['id'] = $row['product_key'];
        $p['order'] = count($products);
        $p['affiliateUrl'] = $row['affiliate_url'] ?: ($p['originalUrl'] ?? null);
        if ($row['affiliate_url']) $hasAffiliate = true;
        if ($source === 'returns') {
            $names = [];
            foreach (($p['sections'] ?? []) as $section) if (isset($sectionNames[$section])) $names[] = $sectionNames[$section];
            $p['categories'] = array_values(array_unique($names));
        } elseif (!isset($p['categories'])) {
            $p['categories'] = array_values(array_filter($p['sections'] ?? [], 'is_string'));
        }
        $products[] = $p;
    }
    return [
        'sourceKey' => $source,
        'sourceUrl' => $meta['sourceUrl'] ?? null,
        'partnerId' => rp_config()['partner_id'] ?? null,
        'collectedAt' => $run ? rp_iso($run['finished_at'] ?: $run['received_at']) : null,
        'complete' => $run ? (bool)(int)$run['complete'] : false,
        'status' => $run['status'] ?? null,
        'count' => count($products),
        'categories' => $categoryNames,
        'categoryCount' => count($categoryNames),
        'carouselPages' => $carouselPages,
        'coverage' => $coverage,
        'affiliateLinkMethod' => $hasAffiliate ? 'stored_affiliate_url' : 'original_url',
        'affiliateApiVerified' => false,
        'products' => $products,
    ];
}

// 기존 catalogue.php 와 같은 형태: 최상위 = 반품마켓, goldbox / specials 하위 객체.
function rp_build_catalogue(PDO $pdo): array {
    $catalogue = rp_source_block($pdo, 'returns');
    $catalogue['goldbox'] = rp_source_block($pdo, 'goldbox');
    $catalogue['specials'] = rp_source_block($pdo, 'specials');
    $catalogue['generatedAt'] = rp_iso(rp_now());
    return $catalogue;
}

function rp_cache_file(): string { return __DIR__ . '/rp-cache/catalogue.json'; }

function rp_write_cache(PDO $pdo): int {
    $dir = dirname(rp_cache_file());
    if (!is_dir($dir)) mkdir($dir, 0775, true);
    $json = json_encode(rp_build_catalogue($pdo), JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE);
    $tmp = rp_cache_file() . '.' . getmypid() . '.tmp';
    file_put_contents($tmp, $json);
    rename($tmp, rp_cache_file());
    return strlen($json);
}

// ---------- 상태 / 명령 (관리자·텔레그램·모니터 공용) ----------
function rp_enqueue(PDO $pdo, string $command, ?string $source): int {
    if (!in_array($command, RP_COMMANDS, true)) throw new InvalidArgumentException('command 는 ' . implode(' / ', RP_COMMANDS) . ' 입니다.');
    if ($source !== null && $source !== 'all' && !in_array($source, RP_SOURCES, true)) throw new InvalidArgumentException('source 는 returns / goldbox / specials / all 입니다.');
    $pdo->prepare('INSERT INTO rp_commands (command, source, created_at) VALUES (?, ?, ?)')->execute([$command, $source, rp_now()]);
    return (int)$pdo->lastInsertId();
}

function rp_status(PDO $pdo): array {
    $heartbeats = [];
    foreach ($pdo->query('SELECT agent, last_seen_at, state FROM rp_heartbeat ORDER BY last_seen_at DESC') as $row) {
        $heartbeats[] = ['agent' => $row['agent'], 'lastSeenAt' => rp_iso($row['last_seen_at']),
            'minutesAgo' => (int)floor((time() - strtotime($row['last_seen_at'] . ' UTC')) / 60), 'state' => json_decode((string)$row['state'], true)];
    }
    $runs = [];
    $stmt = $pdo->prepare('SELECT run_id, status, complete, product_count, started_at, finished_at, received_at FROM rp_runs WHERE source = ? ORDER BY started_at DESC LIMIT 1');
    $active = $pdo->prepare('SELECT COUNT(*) FROM rp_products WHERE source = ? AND active = 1');
    foreach (RP_SOURCES as $source) {
        $stmt->execute([$source]);
        $row = $stmt->fetch() ?: null;
        $active->execute([$source]);
        $runs[$source] = $row ? ['runId' => $row['run_id'], 'status' => $row['status'], 'complete' => (bool)(int)$row['complete'], 'count' => (int)$row['product_count'],
            'finishedAt' => rp_iso($row['finished_at']), 'receivedAt' => rp_iso($row['received_at']),
            'minutesAgo' => (int)floor((time() - strtotime($row['received_at'] . ' UTC')) / 60), 'activeProducts' => (int)$active->fetchColumn()] : null;
    }
    $pending = $pdo->query('SELECT id, command, source, created_at, picked_at FROM rp_commands WHERE done_at IS NULL ORDER BY id DESC LIMIT 10')->fetchAll();
    $done = $pdo->query('SELECT id, command, source, done_at, result FROM rp_commands WHERE done_at IS NOT NULL ORDER BY id DESC LIMIT 5')->fetchAll();
    $events = $pdo->query('SELECT agent, level, message, created_at FROM rp_events ORDER BY id DESC LIMIT 10')->fetchAll();
    return ['ok' => true, 'serverTime' => rp_iso(rp_now()), 'heartbeats' => $heartbeats, 'runs' => $runs, 'pendingCommands' => $pending, 'recentCommands' => $done, 'recentEvents' => $events];
}

function rp_status_text(array $s): string {
    $lines = ['📦 ReturnPick 상태'];
    if (!$s['heartbeats']) $lines[] = '수집기 신호: 아직 없음';
    foreach ($s['heartbeats'] as $h) {
        $state = $h['state'] ?? [];
        $lines[] = sprintf('수집기 %s: %d분 전 · %s%s', $h['agent'], $h['minutesAgo'], $state['phase'] ?? '?', isset($state['outbox']) && $state['outbox'] ? ' · 업로드 대기 ' . $state['outbox'] . '건' : '');
        if (!empty($state['lastAction'])) $lines[] = '  └ ' . $state['lastAction'];
    }
    foreach ($s['runs'] as $source => $r) {
        $lines[] = RP_SOURCE_LABELS[$source] . ': ' . ($r ? sprintf('%s개 표시 · %s · %d분 전 업로드', number_format($r['activeProducts']), $r['complete'] ? '완료' : '부분', $r['minutesAgo']) : '업로드 없음');
    }
    if ($s['pendingCommands']) $lines[] = '대기 명령: ' . implode(', ', array_map(function ($c) { return $c['command'] . ($c['source'] ? '(' . $c['source'] . ')' : ''); }, $s['pendingCommands']));
    return implode("\n", $lines);
}
