<?php
// Shared URL, catalogue and cache validation. No network requests belong here.
if (isset($_SERVER['SCRIPT_FILENAME']) && realpath($_SERVER['SCRIPT_FILENAME']) === __FILE__) {
    http_response_code(404);
    exit;
}
function rp_partner_id_valid($id) {
    return is_string($id) && preg_match('/^(?:(?:goldbox|specials):)?[0-9:]{1,100}$/D', $id) === 1;
}
function rp_clean_coupang_url($raw) {
    if (!is_string($raw) || $raw === '' || strlen($raw) > 8192 ||
        preg_match('/[\x00-\x20\x7F\\\\]/', $raw) ||
        preg_match('/%(?:0[0-9a-f]|1[0-9a-f]|7f)/i', $raw)) return null;
    $parts = parse_url($raw);
    if (!is_array($parts) || !isset($parts['scheme'], $parts['host']) ||
        strtolower($parts['scheme']) !== 'https' ||
        !in_array(strtolower($parts['host']), array('www.coupang.com', 'coupang.com', 'trip.coupang.com'), true) ||
        isset($parts['user']) || isset($parts['pass']) || isset($parts['port'])) return null;
    $pairs = array();
    if (isset($parts['query']) && $parts['query'] !== '') {
        foreach (explode('&', $parts['query']) as $pair) {
            $key = urldecode(explode('=', $pair, 2)[0]);
            if (preg_match('/^lptag(?:\[.*\])?$/iD', $key)) continue;
            $pairs[] = $pair;
        }
    }
    return 'https://' . strtolower($parts['host']) . ($parts['path'] ?? '/') .
        (count($pairs) ? '?' . implode('&', $pairs) : '');
}
function rp_valid_partner_short_url($url) {
    if (!is_string($url) || strlen($url) > 2048 || preg_match('/[\x00-\x20\x7F\\\\]/', $url) ||
        preg_match('/%(?:0[0-9a-f]|1[0-9a-f]|7f)/i', $url)) return false;
    $parts = parse_url($url);
    return is_array($parts) && ($parts['scheme'] ?? '') === 'https' &&
        in_array(strtolower($parts['host'] ?? ''), array('link.coupang.com', 'coupa.ng'), true) &&
        !empty($parts['path']) && $parts['path'] !== '/' &&
        !isset($parts['user']) && !isset($parts['pass']) && !isset($parts['port']) && !isset($parts['fragment']);
}
function rp_partner_json($file, $missing = false) {
    if (is_string($file)) clearstatcache(true, $file);
    if (!is_string($file) || $file === '' || is_link($file)) throw new RuntimeException('invalid_file');
    if (!is_file($file)) {
        if ($missing && !file_exists($file)) return null;
        throw new RuntimeException('missing_file');
    }
    if (@filesize($file) > 32 * 1024 * 1024) throw new RuntimeException('file_too_large');
    $raw = @file_get_contents($file);
    $value = $raw === false ? null : json_decode($raw, true);
    if (!is_array($value)) throw new RuntimeException('invalid_json');
    return $value;
}
function rp_partner_catalogue($file,$offerId=null) {
    $data = rp_partner_json($file);
    if (!isset($data['products']) || !is_array($data['products'])) throw new RuntimeException('invalid_catalogue');
    $products = array();
    $complete = true;
    foreach (array('returns', 'goldbox', 'specials') as $source) {
        $section = $source === 'returns' ? $data : ($data[$source] ?? null);
        if ($section === null) continue;
        if (!isset($section['products']) || !is_array($section['products'])) throw new RuntimeException('invalid_catalogue');
        if (count($section['products']) && empty($section['complete'])) $complete = false;
        foreach ($section['products'] as $position => $row) {
            if (!is_array($row) || !rp_partner_id_valid($row['id'] ?? null)) throw new RuntimeException('invalid_catalogue_id');
            $url = rp_clean_coupang_url($row['originalUrl'] ?? null);
            if (isset($products[$row['id']]) && $products[$row['id']]['sourceUrl'] !== $url) throw new RuntimeException('duplicate_catalogue_id');
            $products[$row['id']] = array('sourceUrl' => $url, 'source' => $source, 'title' => $row['title'] ?? '',
                // Issue-order hints only (rp_partner_issue_order). Never used to build or approve a link.
                'position' => is_int($position) ? $position : PHP_INT_MAX,
                'observedAt' => is_string($row['observedAt'] ?? null) ? $row['observedAt'] : null,
                'endsAt' => is_string($row['promotionEndAtEstimated'] ?? null) ? $row['promotionEndAtEstimated'] : null);
            if ($source==='returns' && ($offerId===null || $offerId===$row['id']))
                $products[$row['id']]['offerCheck']=rp_return_evidence($row,$row['id'],time());
        }
    }
    return array('products' => $products, 'complete' => $complete);
}
function rp_partner_cache_valid($cache) {
    return is_array($cache) && ($cache['version'] ?? null) === 1 && isset($cache['links']) && is_array($cache['links']);
}
// Rocket Fresh (optional market). Kept out of rp_partner_catalogue() so partner sync, its completeness gate and its
// API quota are unchanged. A verified Fresh row can use its own or its original market’s preissued link.
function rp_fresh_id_valid($id) {
    return is_string($id) && preg_match('/^rocketfresh:[1-9][0-9]{0,24}:[1-9][0-9]{0,24}:[1-9][0-9]{0,24}$/D', $id) === 1;
}
function rp_public_id_valid($id) {
    return rp_partner_id_valid($id) || rp_fresh_id_valid($id);
}
function rp_fresh_badge_valid($url) {
    if (!is_string($url) || preg_match('/[\x00-\x20\x7F\\\\]/', $url)) return false;
    $parts = parse_url($url);
    return is_array($parts) && ($parts['scheme'] ?? '') === 'https' && !isset($parts['user']) &&
        !isset($parts['pass']) && !isset($parts['port']) && !isset($parts['query']) && !isset($parts['fragment']) &&
        preg_match('/^(?:image|t|thumbnail[0-9]*|static)\.coupangcdn\.com$/D', strtolower($parts['host'] ?? '')) === 1 &&
        preg_match('#^/image/coupang/rds/logo/(?:mdpi|hdpi|xhdpi|xxhdpi)/logo_fresh_medium\.png$#D', $parts['path'] ?? '') === 1;
}
// Exact option URL only: /vp/products/<pid>?itemId=<iid>&vendorItemId=<vid> plus the listing's own sourceType tags.
function rp_fresh_option_url($row, $triple) {
    $raw = $row['originalUrl'] ?? null;
    if (!is_string($raw) || $raw === '' || strlen($raw) > 2048 || preg_match('/[\x00-\x20\x7F\\\\]/', $raw) ||
        preg_match('/%(?:0[0-9a-f]|1[0-9a-f]|7f)/i', $raw)) return null;
    $parts = parse_url($raw);
    if (!is_array($parts) || ($parts['scheme'] ?? '') !== 'https' || ($parts['host'] ?? '') !== 'www.coupang.com' ||
        isset($parts['user']) || isset($parts['pass']) || isset($parts['port']) || isset($parts['fragment']) ||
        ($parts['path'] ?? '') !== '/vp/products/' . $triple[0] || !isset($parts['query'])) return null;
    $seen = array();
    foreach (explode('&', $parts['query']) as $pair) {
        $item = explode('=', $pair, 2);
        $key = $item[0];
        if (isset($seen[$key]) || !in_array($key, array('itemId', 'vendorItemId', 'sourceType', 'subSourceType'), true) ||
            !isset($item[1]) || preg_match('/^[A-Za-z0-9_.-]{1,100}$/D', $item[1]) !== 1) return null;
        $seen[$key] = $item[1];
    }
    if (($seen['itemId'] ?? null) !== $triple[1] || ($seen['vendorItemId'] ?? null) !== $triple[2]) return null;
    return $raw;
}
function rp_fresh_row_valid($row, $id) {
    if (!is_array($row) || ($row['id'] ?? null) !== $id || ($row['sourceKey'] ?? null) !== 'rocketfresh') return false;
    $triple = array_slice(explode(':', $id), 1);
    if (array((string) ($row['productId'] ?? ''), (string) ($row['itemId'] ?? ''), (string) ($row['vendorItemId'] ?? '')) !== $triple) return false;
    $market = $row['freshOriginMarket'] ?? null;
    if (!in_array($market, array('rocketfresh', 'goldbox', 'specials'), true) ||
        ($row['freshOriginId'] ?? null) !== $market . ':' . implode(':', $triple) ||
        ($row['freshOrigin'] ?? null) !== ($market === 'rocketfresh' ? 'category' : 'badge') ||
        ($row['priceBasis'] ?? null) !== 'listed' || !empty($row['soldOut'])) return false;
    $evidence = $row['freshEvidence'] ?? null;
    if (!is_array($evidence) || ($evidence['priceKind'] ?? null) !== 'ordinary') return false;
    if (($evidence['kind'] ?? null) === 'delivery-badge') {
        $badge = $evidence['badgeUrl'] ?? null;
        $types = is_array($row['deliveryTypes'] ?? null) ? $row['deliveryTypes'] : array();
        $label = false;
        foreach ($types as $type) if (is_string($type) && preg_match('/^(?:로켓\s?)?프레(?:시|쉬)$/uD', trim($type))) $label = true;
        if (!$label) return false;
        // Text-only evidence (visible official badge text) is valid only for dedicated category rows.
        if ($badge === null) {
            if ($market !== 'rocketfresh' || ($evidence['source'] ?? null) !== 'text' ||
                (($row['deliveryBadgeUrl'] ?? null) !== null && !rp_fresh_badge_valid($row['deliveryBadgeUrl']))) return false;
        } elseif (!rp_fresh_badge_valid($badge)) return false;
    } elseif (($evidence['kind'] ?? null) !== 'delivery-badge-id' || $market !== 'specials' || ($evidence['badgeId'] ?? null) !== 'ROCKET_FRESH') {
        return false;
    }
    return rp_fresh_option_url($row, $triple) !== null;
}
// Returns the published Fresh row (or null). Throws RuntimeException when the catalogue cannot be read.
function rp_fresh_product($id, $catalogueFile) {
    if (!rp_fresh_id_valid($id)) return null;
    $data = rp_partner_json($catalogueFile);
    $block = $data['rocketfresh'] ?? null;
    if (!is_array($block) || !isset($block['products']) || !is_array($block['products'])) return null;
    foreach ($block['products'] as $row) {
        if (is_array($row) && ($row['id'] ?? null) === $id) return rp_fresh_row_valid($row, $id) ? $row : null;
    }
    return null;
}
function rp_fresh_target($id, $catalogueFile, $cacheFile = null) {
    if (!rp_fresh_id_valid($id)) return array('status' => 400, 'url' => null);
    try { $row = rp_fresh_product($id, $catalogueFile); }
    catch (Throwable $error) { return array('status' => 503, 'url' => null); }
    if ($row === null) return array('status' => 404, 'url' => null);
    $source = rp_fresh_option_url($row, array_slice(explode(':', $id), 1));
    try { $cache = rp_partner_json($cacheFile, true); }
    catch (Throwable $error) { $cache = null; }
    foreach (array_unique(array($id, $row['freshOriginId'])) as $key) {
        $target = rp_ready_url($cache,$key,$source);
        if ($target !== null) return array('status'=>302,'url'=>$target);
    }
    return array('status'=>302,'url'=>$source);
}
function rp_partner_target($id, $catalogueFile, $cacheFile) {
    if (rp_fresh_id_valid($id)) return rp_fresh_target($id, $catalogueFile, $cacheFile);
    if (!rp_partner_id_valid($id)) return array('status' => 400, 'url' => null);
    try { $catalogue = rp_partner_catalogue($catalogueFile,$id); }
    catch (Throwable $error) { return array('status' => 503, 'url' => null); }
    $source = $catalogue['products'][$id]['sourceUrl'] ?? null;
    if (!$source) return array('status' => 404, 'url' => null);
    try { $cache = rp_partner_json($cacheFile, true); }
    catch (Throwable $error) { $cache = null; }
    return array('status'=>302,'url'=>rp_ready_url($cache,$id,$source,$catalogue['products'][$id]['offerCheck'] ?? null) ?? $source);
}
// A product-options link is never treated as a preselected return. Its use is
// conditional on the CURRENT listing. No click, URL rewrite, or permanent approval.
function rp_return_evidence($row,$id,$now) {
    if (!is_array($row) || !is_string($id) || !preg_match('/^[1-9]\d*:[1-9]\d*:[1-9]\d*$/D',$id) ||
        explode(':',$id)!==array($row['productId']??null,$row['itemId']??null,$row['vendorItemId']??null)) return 'mismatch';
    if (!empty($row['soldOut'])) return 'sold_out';
    $stamp=$row['observedAt']??null;
    if (!is_string($stamp) || !preg_match('/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/D',$stamp) ||
        !($at=strtotime($stamp)) || $at>$now+300 || $at<$now-72*3600) return 'stale';
    if (isset($row['priceCheck']) && (!is_array($row['priceCheck']['fields']??null) ||
        !in_array('usedLowestPrice',$row['priceCheck']['fields'],true))) return 'stale';
    $summary=$row['usedOfferSummary']??null;
    $price=$row['usedLowestPrice']??null;
    $count=$row['displayedOfferCount']??null;
    if (!is_string($summary) || strlen($summary)>2048 || !is_int($price) || $price<=0 ||
        preg_match_all('/최저\s*([0-9,]+)\s*원/u',$summary,$prices)!==1 ||
        str_replace(',','',$prices[1][0])!==(string)$price) return 'price';
    if (!is_int($count) || $count<1 || !preg_match('/\(([0-9,]+)\)/',$summary,$m) ||
        str_replace(',','',$m[1])!==(string)$count) return 'stock';
    if (!is_array($row['conditionLabels']??null)) return 'grade';
    foreach ($row['conditionLabels'] as $label) {
        if (is_string($label) && preg_match('/^반품\s*-\s*(최상|상|중|하)$/uD',$label,$m) &&
            preg_match('/반품\s*-\s*'.$m[1].'(?=\s|,|\(|$)/u',$summary)) return 'verified';
    }
    return 'grade';
}
function rp_option_wrapper_tag($url,$id) {
    if (!is_string($url) || strpos($url,'https://link.coupang.com/re/AFFSDP?')!==0) return null;
    $tokens=rp_partner_landing_tokens($url);
    if (!$tokens || isset($tokens['landingType']) ||
        array($tokens['productId']??null,$tokens['itemId']??null,$tokens['vendorItemId']??null)!==explode(':',$id)) return null;
    $fields=array();
    foreach (explode('&',parse_url($url,PHP_URL_QUERY)) as $pair) {
        $part=explode('=',$pair,2);
        if (!in_array($part[0],array('pageKey','pageType','productId','itemId','vendorItemId','lptag','traceid'),true) ||
            isset($fields[$part[0]]) || empty($part[1])) return null;
        $fields[$part[0]]=urldecode($part[1]);
    }
    return $fields['lptag']??null;
}
function rp_option_candidate($cache,$id,$record) {
    if (!is_string($id) || !preg_match('/^[1-9]\d*:[1-9]\d*:[1-9]\d*$/D',$id) ||
        ($record['status']??'')!=='needs_review' || ($record['reason']??'')!=='used_context_review' ||
        ($record['validation']['method']??'')==='manual_browser' ||
        !is_string($record['shortenUrl']??null) || !preg_match('~^https://link\.coupang\.com/a/[A-Za-z0-9_-]{1,256}$~D',$record['shortenUrl'])) return false;
    $pilot=$cache['pilotValidation']??null;
    $pid=$pilot['id']??'';
    $ref=$cache['links'][$pid]??null;
    if (!$pid || ($ref['status']??'')!=='ready' || ($ref['validation']['method']??'')!=='manual_browser' ||
        empty($ref['validation']['optionsConfirmed']) || empty($ref['validation']['priceConfirmed']) ||
        empty($pilot['sourceHash']) || $pilot['sourceHash']!==($ref['sourceHash']??null)) return false;
    $tag=rp_option_wrapper_tag($ref['landingUrl']??null,$pid);
    return $tag && $tag===rp_option_wrapper_tag($record['landingUrl']??null,$id);
}
function rp_option_source($id,$source) {
    return rp_partner_option_matches($id,$source) && strpos($source,'https://www.coupang.com/vp/products/'.explode(':',$id)[0].'?')===0 &&
        (rp_partner_offer_tokens($source)['landingType']??null)==='USED_DETAIL';
}
function rp_offer_record($cache,$id,$source) {
    if (!rp_partner_cache_valid($cache) || !$source) return null;
    $hash = hash('sha256',$source);
    $record = $cache['links'][$id] ?? null;
    if (($record['sourceHash'] ?? '') !== $hash) $record = $cache['preissued'][$id][$hash] ?? null;
    return ($record['sourceHash']??null)===$hash ? $record : null;
}
function rp_ready_url($cache,$id,$source,$offerCheck=null) {
    $record=rp_offer_record($cache,$id,$source);
    if (!$record) return null;
    if ($offerCheck==='verified' &&
        rp_option_candidate($cache,$id,$record) && rp_option_source($id,$source)) return $record['shortenUrl'];
    if (($record['status'] ?? '') !== 'ready' ||
        !rp_valid_partner_short_url($record['shortenUrl'] ?? null)) return null;
    return $record['shortenUrl'];
}
function rp_option_record($cache,$id,$source,$result,$now) {
    if (!rp_option_source($id,$source) || rp_partner_landing_check($source,$result['landingUrl']??null)!=='used_context_review') return null;
    $row=array('sourceHash'=>hash('sha256',$source),'landingUrl'=>$result['landingUrl'],
        'shortenUrl'=>$result['shortenUrl']??null,'status'=>'needs_review','reason'=>'used_context_review',
        'updatedAt'=>gmdate('c',$now),'validation'=>array('method'=>'product_options','identifiersPreserved'=>true));
    return rp_option_candidate($cache,$id,$row)?$row:null;
}
function rp_partner_offer_tokens($url) {
    $source = rp_clean_coupang_url($url);
    if ($source === null) return null;
    $parts = parse_url($source);
    $result = array('host' => $parts['host'], 'path' => $parts['path'] ?? '/');
    if (preg_match('~/vp/products/([0-9]+)(?:/|$)~D', $result['path'], $match)) $result['productId'] = $match[1];
    if ($result['host']==='trip.coupang.com' && preg_match('~^/tp/products/([0-9]+)$~D',$result['path'],$trip)) $result['productId']=$trip[1];
    foreach (explode('&', $parts['query'] ?? '') as $pair) {
        $item = explode('=', $pair, 2);
        $key = urldecode($item[0]);
        if (!in_array($key, array('productId', 'itemId', 'vendorItemId', 'landingType'), true)) continue;
        $value = urldecode($item[1] ?? '');
        if ($value === '' || isset($result['query:' . $key])) return null;
        $result['query:' . $key] = $value;
        if ($key === 'productId' && isset($result['productId']) && $result['productId'] !== $value) return null;
        $result[$key] = $value;
    }
    return $result;
}
function rp_partner_option_matches($id, $url) {
    $tokens = rp_partner_offer_tokens($url);
    return $tokens !== null && array_slice(explode(':', (string)$id), -3) ===
        array($tokens['productId'] ?? null, $tokens['itemId'] ?? null, $tokens['vendorItemId'] ?? null);
}
function rp_partner_landing_tokens($url) {
    $direct = rp_partner_offer_tokens($url);
    if ($direct !== null) return $direct;
    if (!is_string($url) || strlen($url) > 8192 || preg_match('/[\x00-\x20\x7F\\\\]/', $url) ||
        preg_match('/%(?:0[0-9a-f]|1[0-9a-f]|7f)/i', $url)) return null;
    $parts = parse_url($url);
    // The API returns this official product-landing wrapper, not always /vp/products/.
    if (!is_array($parts) || ($parts['scheme'] ?? '') !== 'https' ||
        strtolower($parts['host'] ?? '') !== 'link.coupang.com' || ($parts['path'] ?? '') !== '/re/AFFSDP' ||
        isset($parts['user']) || isset($parts['pass']) || isset($parts['port']) || isset($parts['fragment'])) return null;
    $values = array();
    foreach (explode('&', $parts['query'] ?? '') as $pair) {
        $item = explode('=', $pair, 2);
        $key = urldecode($item[0]);
        if (!in_array($key, array('pageKey', 'pageType', 'productId', 'itemId', 'vendorItemId', 'landingType'), true)) continue;
        if (isset($values[$key])) return null;
        $values[$key] = urldecode($item[1] ?? '');
        if ($values[$key] === '') return null;
    }
    if (empty($values['pageKey']) || !ctype_digit($values['pageKey']) ||
        (isset($values['pageType']) && $values['pageType'] !== 'PRODUCT') ||
        (isset($values['productId']) && $values['productId'] !== $values['pageKey'])) return null;
    // Comparison tokens only: these are never used to assemble a redirect URL.
    $result = array('host' => 'www.coupang.com', 'path' => '/vp/products/' . $values['pageKey'], 'productId' => $values['pageKey']);
    foreach (array('itemId', 'vendorItemId', 'landingType') as $key) if (isset($values[$key])) $result[$key] = $values[$key];
    return $result;
}
function rp_partner_landing_check($source, $landing) {
    if ($landing === null || $landing === '') return 'missing_landing';
    $before = rp_partner_offer_tokens($source);
    $after = rp_partner_landing_tokens($landing);
    if (!$before || !$after) return 'invalid_landing';
    if (($before['landingType'] ?? '') === 'USED_DETAIL' &&
        (!isset($before['productId'], $before['itemId'], $before['vendorItemId']))) return 'incomplete_source_selection';
    if ($before['host']==='trip.coupang.com' && ($before['host']!==$after['host'] || $before['path']!==$after['path'])) return 'selection_mismatch';
    if (isset($before['productId'])) {
        if (($after['productId'] ?? null) !== $before['productId']) return 'selection_mismatch';
    } elseif ($before['host'] !== $after['host'] || $before['path'] !== $after['path']) return 'selection_mismatch';
    foreach (array('itemId', 'vendorItemId', 'landingType') as $key) {
        if (isset($before[$key]) && ($after[$key] ?? null) !== $before[$key]) {
            if ($key === 'landingType' && $before[$key] === 'USED_DETAIL' && !isset($after[$key])) return 'used_context_review';
            return 'selection_mismatch';
        }
    }
    return 'identifiers_match';
}
