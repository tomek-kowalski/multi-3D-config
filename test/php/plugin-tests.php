<?php
/**
 * Security and lifecycle tests of the multi3d-configurator plugin, run against the WordPress stub
 * (test/php/wp-stub.php, SQLite). Usage: php test/php/plugin-tests.php
 *
 * TEST CODE ONLY — never deployed.
 */

$db      = tempnam( sys_get_temp_dir(), 'multi3d-db-' );
$uploads = sys_get_temp_dir() . '/multi3d-uploads-' . bin2hex( random_bytes( 4 ) );
putenv( "MULTI3D_TEST_DB={$db}" );
putenv( "MULTI3D_TEST_UPLOADS={$uploads}" );
require __DIR__ . '/wp-stub.php';
stub_boot_plugin();

// ---------------------------------------------------------------- mini test framework

$failures = 0;
$passed   = 0;
function check( $condition, $message ) {
	global $failures, $passed;
	if ( $condition ) {
		++$passed;
		return;
	}
	++$failures;
	$trace = debug_backtrace()[0];
	fwrite( STDERR, "  FAIL: {$message} (line {$trace['line']})\n" );
}
function same( $expected, $actual, $message ) {
	check( $expected === $actual, $message . ' — expected ' . var_export( $expected, true ) . ', got ' . var_export( $actual, true ) );
}
function test( $name, callable $fn ) {
	global $wpdb;
	// Each test starts without rate-limit counters or used nonces.
	$wpdb->query( "DELETE FROM wp_options WHERE option_name LIKE '_transient_multi3d_rl_%' OR option_name LIKE '_transient_multi3d_nonce_%'" );
	echo "- {$name}\n";
	$fn();
}

function token() {
	return multi3d_random_token();
}

/** A request as the BFF signs it (src/server/wordpress.ts). */
function signed( $method, $route, $session = '', $body = '', array $override = array() ) {
	$timestamp = (string) ( $override['timestamp'] ?? time() );
	$nonce     = $override['nonce'] ?? token();
	$ip        = $override['ip'] ?? '198.51.100.10';
	$secret    = $override['secret'] ?? MULTI3D_BFF_SECRET;
	$canonical = implode( "\n", array( 'multi3d-bff-v1', $method, $override['signed_route'] ?? $route, $timestamp, $nonce, hash( 'sha256', $override['signed_body'] ?? $body ), $override['signed_session'] ?? $session, $ip ) );
	return new WP_REST_Request(
		$method,
		$route,
		array(
			'X-Multi3D-Timestamp' => $timestamp,
			'X-Multi3D-Nonce'     => $nonce,
			'X-Multi3D-Session'   => $session,
			'X-Multi3D-Client-IP' => $ip,
			'X-Multi3D-Signature' => hash_hmac( 'sha256', $canonical, $secret ),
		),
		$body
	);
}

function call( $method, $route, $session = '', $json = null, array $override = array() ) {
	$body = is_string( $json ) ? $json : ( null === $json ? '' : json_encode( $json ) );
	return stub_rest_dispatch( signed( $method, $route, $session, $body, $override ) );
}

/** A cart payload as the configurator's server builds it (src/server/shop/cartTransfer.ts). */
function cart_order( array $items, array $override = array() ) {
	return array_merge(
		array(
			'format'                => 'multi3d-order',
			'schemaVersion'         => 2,
			'transferId'            => multi3d_uuid4(),
			'issuedAt'              => time(),
			'expiresAt'             => time() + 900,
			'modules'               => array(
				array(
					'moduleId'   => 'module-1',
					'typeId'     => 'clickbed-o',
					'productSku' => 'CFG-CLICKBED-O',
					'items'      => $items,
				),
			),
			'acceptedConfirmations' => array( 'module-1:terms' ),
			'arrangement'           => array( 'format' => 'multi3d-arrangement' ),
		),
		$override
	);
}

function sign_cart( $json, $secret = MULTI3D_BFF_SECRET ) {
	return hash_hmac( 'sha256', "multi3d-cart-v2\n" . $json, $secret );
}

function fresh_customer() {
	WC()->initialize_session();
	WC()->session->set_customer_session_cookie( true );
	wc_load_cart();
}

function snapshot_json( $width = 4000 ) {
	return json_encode(
		array(
			'format'        => 'multi3d-configuration-snapshot',
			'schemaVersion' => 1,
			'arrangement'   => array( 'format' => 'multi3d-arrangement', 'schemaVersion' => 1, 'room' => array( 'width' => $width ), 'modules' => array() ),
			'presentation'  => new stdClass(),
		)
	);
}

function share_payload( $token, $width = 4000 ) {
	return array( 'token_hash' => hash( 'sha256', $token ), 'snapshot' => snapshot_json( $width ), 'schema_version' => 1 );
}

function reserve( $session, $sha = null, $token = null ) {
	$response = call( 'POST', '/multi3d/v1/quotes', $session, array( 'arrangement_sha256' => $sha ?? str_repeat( 'a', 64 ), 'share' => share_payload( $token ?? token() ) ) );
	return $response;
}

/** PNG bytes of gallery image n in the fixtures. */
function quote_png( $n ) {
	return "\x89PNG\r\n\x1a\n{$n}";
}

/** An accepted AI photograph of the gallery with a completed generation receipt of `$session` for `$sha`. */
function ai_image( $session, $sha, $png, $gallery_id ) {
	return array(
		'view'        => 'front',
		'galleryId'   => $gallery_id,
		'source'      => 'ai',
		'review'      => 'accepted',
		'enhancement' => array(
			'receiptId' => ai_completed_receipt( $session, $sha, $png ),
			'imageHash' => hash( 'sha256', $png ),
			'provider'  => 'test-provider',
			'model'     => null,
			'width'     => 2048,
			'height'    => 1152,
		),
	);
}

/** Stores the reserved quotation with `$images` accepted AI photographs (image n is quote_png( n )). */
function store_quote( $session, $id, $number, $sha = null, $images = 1 ) {
	$sha  = $sha ?? str_repeat( 'a', 64 );
	$list = array();
	for ( $n = 1; $n <= $images; $n++ ) {
		$list[] = ai_image( $session, $sha, quote_png( $n ), "g-{$n}" );
	}
	return call(
		'PUT',
		"/multi3d/v1/quotes/{$id}",
		$session,
		array(
			'number'             => $number,
			'quote'              => json_encode( array( 'format' => 'multi3d-quote', 'number' => $number, 'total' => 100 ) ),
			'renderings'         => json_encode( $list ),
			'arrangement_sha256' => $sha,
		)
	);
}

function full_quote( $session ) {
	$r = reserve( $session );
	$q = $r->get_data();
	store_quote( $session, $q['id'], $q['number'] );
	call( 'POST', "/multi3d/v1/quotes/{$q['id']}/pdf", $session, "%PDF-1.7 test quote {$q['number']}" );
	return $q;
}

function full_quote_without_images( $session ) {
	$q = reserve( $session )->get_data();
	store_quote( $session, $q['id'], $q['number'], null, 0 );
	call( 'POST', "/multi3d/v1/quotes/{$q['id']}/pdf", $session, "%PDF-1.7 test quote {$q['number']}" );
	return $q;
}

function rows( $table, $where = '1=1' ) {
	global $wpdb;
	return $wpdb->get_results( 'SELECT * FROM ' . multi3d_table( $table ) . " WHERE {$where}" );
}

function mails() {
	global $wpdb;
	return $wpdb->get_results( 'SELECT * FROM stub_mail ORDER BY id' );
}

$A = token();
$B = token();

// ---------------------------------------------------------------- schema

test(
	'installs the tables with unique indexes for quotation numbers and token hashes',
	function () {
		global $wpdb;
		same( '3', get_option( 'multi3d_db_version' ), 'schema version recorded' );
		check( null !== $wpdb->get_var( "SELECT COUNT(*) FROM wp_multi3d_ai_ledger" ), 'AI generation ledger table installed' );
		$row = array( 'id' => multi3d_uuid4(), 'number' => 'OF-20260101-AAAAAA', 'owner_hash' => str_repeat( 'b', 64 ), 'arrangement_sha256' => str_repeat( 'c', 64 ), 'status' => 'reserved', 'created_at' => multi3d_now_utc() );
		check( false !== $wpdb->insert( multi3d_table( 'quotes' ), $row ), 'first insert' );
		$row['id'] = multi3d_uuid4();
		check( false === $wpdb->insert( multi3d_table( 'quotes' ), $row ), 'duplicate number rejected by the database' );
		check( multi3d_is_duplicate_key_error( $wpdb->last_error ), 'reported as a duplicate key' );
		$wpdb->delete( multi3d_table( 'quotes' ), array( 'number' => 'OF-20260101-AAAAAA' ) );
		check( (bool) preg_match( MULTI3D_UUID_RE, multi3d_uuid4() ), 'UUID v4 format' );
	}
);

// ---------------------------------------------------------------- server-to-server authentication

test(
	'accepts only fresh, unreplayed requests signed with the shared secret',
	function () use ( $A ) {
		same( 200, call( 'GET', '/multi3d/v1/quotes', $A )->get_status(), 'valid signature' );
		same( 401, call( 'GET', '/multi3d/v1/quotes', $A, null, array( 'secret' => str_repeat( 'x', 40 ) ) )->get_status(), 'wrong secret' );
		same( 401, call( 'POST', '/multi3d/v1/shares', $A, share_payload( token() ), array( 'signed_body' => '{}' ) )->get_status(), 'altered body' );
		same( 401, call( 'GET', '/multi3d/v1/quotes', $A, null, array( 'signed_route' => '/multi3d/v1/shares' ) )->get_status(), 'other route' );
		same( 401, call( 'GET', '/multi3d/v1/quotes', $A, null, array( 'signed_session' => token() ) )->get_status(), 'swapped session' );
		same( 401, call( 'GET', '/multi3d/v1/quotes', $A, null, array( 'timestamp' => time() - 400 ) )->get_status(), 'stale timestamp' );
		$nonce = token();
		same( 200, call( 'GET', '/multi3d/v1/quotes', $A, null, array( 'nonce' => $nonce ) )->get_status(), 'first use of a nonce' );
		same( 401, call( 'GET', '/multi3d/v1/quotes', $A, null, array( 'nonce' => $nonce ) )->get_status(), 'replayed nonce' );
		$unsigned = new WP_REST_Request( 'POST', '/multi3d/v1/quotes', array(), '{}' );
		same( 401, stub_rest_dispatch( $unsigned )->get_status(), 'unsigned request' );
	}
);

test(
	'the former public quotation endpoints no longer exist; legacy quotations stay unreachable and unowned',
	function () use ( $A ) {
		global $wpdb;
		$legacy = wp_insert_post( array( 'post_type' => 'multi3d_quote', 'post_status' => 'private', 'post_title' => 'OF-20261001-ABCD' ) );
		update_post_meta( $legacy, '_multi3d_quote', '{"format":"multi3d-quote","number":"OF-20261001-ABCD"}' );
		update_post_meta( $legacy, '_multi3d_quote_status', 'temporary' );
		update_post_meta( $legacy, '_multi3d_quote_expires', time() + 86400 );
		// Old public calls (unsigned, by number).
		$old_email = new WP_REST_Request( 'POST', '/multi3d/v1/quotes/OF-20261001-ABCD/email', array( 'Content-Type' => 'application/json' ), '{"email":"x@y.pl"}' );
		same( 404, stub_rest_dispatch( $old_email )->get_status(), 'old e-mail endpoint gone' );
		$old_render = new WP_REST_Request( 'POST', '/multi3d/v1/quotes/OF-20261001-ABCD/renderings/1', array(), "\x89PNG\r\n\x1a\n" );
		same( 404, stub_rest_dispatch( $old_render )->get_status(), 'old rendering endpoint gone' );
		// Even a correctly signed request cannot address a quotation by number.
		same( 404, call( 'POST', '/multi3d/v1/quotes/OF-20261001-ABCD/email', $A, array( 'email' => 'x@y.pl' ) )->get_status(), 'number is not an identifier' );
		// No session lists or owns it.
		$listed = call( 'GET', '/multi3d/v1/quotes', $A )->get_data();
		check( ! in_array( 'OF-20261001-ABCD', array_column( $listed['quotes'], 'number' ), true ), 'not listed for any session' );
		same( 0, (int) $wpdb->get_var( 'SELECT COUNT(*) FROM ' . multi3d_table( 'quotes' ) . " WHERE number = 'OF-20261001-ABCD'" ), 'no ownership row was created' );
		same( 0, count( mails() ), 'nothing was e-mailed' );
	}
);

// ---------------------------------------------------------------- quotations: numbers, ownership

test(
	'reserves quotations with a UUID and a unique number; number collisions are retried in the transaction',
	function () use ( $A ) {
		$first = reserve( $A )->get_data();
		check( (bool) preg_match( MULTI3D_UUID_RE, $first['id'] ), 'internal id is a UUID v4' );
		check( (bool) preg_match( '/^OF-\d{8}-[A-Z2-9]{6}$/', $first['number'] ), 'human-readable number' );
		$collisions = array();
		add_action( 'multi3d_quote_number_collision', function ( $n ) use ( &$collisions ) { $collisions[] = $n; } );
		// The next two candidates collide with the existing number; the third is free.
		add_filter( 'multi3d_quote_number', fn( $number, $attempt ) => $attempt < 2 ? $first['number'] : $number, 10, 2 );
		$second = reserve( $A );
		same( 201, $second->get_status(), 'reserved despite collisions' );
		check( $second->get_data()['number'] !== $first['number'], 'a different number' );
		same( array( $first['number'], $first['number'] ), $collisions, 'two collisions handled' );
		same( 1, count( rows( 'quotes', "number = '{$first['number']}'" ) ), 'number still unique' );

		// Every candidate collides: the reservation fails and leaves nothing behind (rollback).
		remove_all_filters( 'multi3d_quote_number' );
		add_filter( 'multi3d_quote_number', fn( $number ) => $first['number'], 10, 2 );
		$token  = token();
		$before = array( count( rows( 'quotes' ) ), count( rows( 'shared_configs' ) ) );
		same( 500, reserve( $A, null, $token )->get_status(), 'exhausted attempts' );
		same( $before, array( count( rows( 'quotes' ) ), count( rows( 'shared_configs' ) ) ), 'no orphan rows' );
		same( 0, count( rows( 'shared_configs', "token_hash = '" . hash( 'sha256', $token ) . "'" ) ), 'snapshot rolled back' );
		remove_all_filters( 'multi3d_quote_number' );
		remove_all_filters( 'multi3d_quote_number_collision' );
	}
);

test(
	'a failure after the quotation row rolls the whole reservation back (duplicate token hash)',
	function () use ( $A ) {
		$token  = token();
		same( 201, reserve( $A, null, $token )->get_status(), 'first' );
		$before = count( rows( 'quotes' ) );
		same( 500, reserve( $A, null, $token )->get_status(), 'same token hash rejected' );
		same( $before, count( rows( 'quotes' ) ), 'quotation row rolled back' );
	}
);

test(
	'only the owning session can store, read, e-mail or claim a quotation (the secret alone is not enough)',
	function () use ( $A, $B ) {
		$q  = reserve( $A )->get_data();
		$id = $q['id'];
		same( 404, store_quote( $B, $id, $q['number'] )->get_status(), 'B cannot store A\'s quotation' );
		same( 404, store_quote( '', $id, $q['number'] )->get_status(), 'no session cannot either' );
		same( 201, store_quote( $A, $id, $q['number'] )->get_status(), 'A stores it' );
		same( 404, call( 'POST', "/multi3d/v1/quotes/{$id}/pdf", $B, '%PDF-1.7 forged' )->get_status(), 'B cannot upload the PDF' );
		same( 201, call( 'POST', "/multi3d/v1/quotes/{$id}/pdf", $A, '%PDF-1.7 genuine' )->get_status(), 'A uploads the PDF' );
		same( 404, call( 'GET', "/multi3d/v1/quotes/{$id}/pdf", $B )->get_status(), 'B cannot read the PDF' );
		same( 409, call( 'GET', "/multi3d/v1/quotes/{$id}/pdf", $A )->get_status(), 'not handed out before it is registered' );
		same( 404, call( 'POST', "/multi3d/v1/quotes/{$id}/inquiry", $B, array( 'delivery' => 'pdf' ) )->get_status(), 'B cannot register it' );
		same( 201, call( 'POST', "/multi3d/v1/quotes/{$id}/inquiry", $A, array( 'delivery' => 'pdf' ) )->get_status(), 'A registers it' );
		same( 200, call( 'GET', "/multi3d/v1/quotes/{$id}/pdf", $A )->get_status(), 'A reads the PDF' );
		same( 404, call( 'POST', "/multi3d/v1/quotes/{$id}/email", $B, array( 'email' => 'attacker@example.com' ) )->get_status(), 'B cannot e-mail it' );
		same( 404, call( 'POST', "/multi3d/v1/quotes/{$id}/cart-claim", $B )->get_status(), 'B cannot claim it' );
		same( 404, call( 'POST', "/multi3d/v1/quotes/{$id}/renderings/1", $B, "\x89PNG\r\n\x1a\nX" )->get_status(), 'B cannot add renderings' );
		$listed_b = call( 'GET', '/multi3d/v1/quotes', $B )->get_data()['quotes'];
		check( ! in_array( $id, array_column( $listed_b, 'id' ), true ), 'not in B\'s list' );
		$listed_a = call( 'GET', '/multi3d/v1/quotes', $A )->get_data()['quotes'];
		check( in_array( $id, array_column( $listed_a, 'id' ), true ), 'in A\'s list' );
		same( 0, count( array_filter( mails(), fn( $m ) => 'attacker@example.com' === $m['recipient'] ) ), 'nothing sent for B' );
	}
);

test(
	'stores the quotation once, with the reserved number and exactly the reserved configuration',
	function () use ( $A ) {
		$q = reserve( $A, str_repeat( 'd', 64 ) )->get_data();
		same( 422, store_quote( $A, $q['id'], 'OF-20260101-ZZZZZZ', str_repeat( 'd', 64 ) )->get_status(), 'other number' );
		same( 422, store_quote( $A, $q['id'], $q['number'], str_repeat( 'e', 64 ) )->get_status(), 'other configuration' );
		same( 404, call( 'POST', "/multi3d/v1/quotes/{$q['id']}/pdf", $A, '%PDF-1.7' )->get_status(), 'no PDF before the document' );
		same( 201, store_quote( $A, $q['id'], $q['number'], str_repeat( 'd', 64 ) )->get_status(), 'stored' );
		same( 409, store_quote( $A, $q['id'], $q['number'], str_repeat( 'd', 64 ) )->get_status(), 'never overwritten' );
		same( 422, call( 'POST', "/multi3d/v1/quotes/{$q['id']}/pdf", $A, 'not a pdf' )->get_status(), 'PDF validated' );
		same( 201, call( 'POST', "/multi3d/v1/quotes/{$q['id']}/pdf", $A, '%PDF-1.7 first' )->get_status(), 'PDF stored' );
		same( 200, call( 'POST', "/multi3d/v1/quotes/{$q['id']}/pdf", $A, '%PDF-1.7 second' )->get_status(), 'PDF write-once' );
		same( '%PDF-1.7 first', file_get_contents( multi3d_quote_dir( $q['id'] ) . '/quote.pdf' ), 'first PDF kept' );
		same( 422, call( 'POST', "/multi3d/v1/quotes/{$q['id']}/renderings/2", $A, "\x89PNG\r\n\x1a\nX" )->get_status(), 'only the declared renderings' );
		same( 404, call( 'POST', "/multi3d/v1/quotes/{$q['id']}/renderings/7", $A, "\x89PNG\r\n\x1a\nX" )->get_status(), 'at most 6 gallery images' );
		same( 201, call( 'POST', "/multi3d/v1/quotes/{$q['id']}/renderings/1", $A, quote_png( 1 ) )->get_status(), 'rendering stored' );
		$row = rows( 'quotes', "id = '{$q['id']}'" )[0];
		same( 'stored', $row['status'], 'status' );
		same( multi3d_utc_plus_days( 60, $row['created_at'] ), $row['expires_at'], '60-day retention' );
		same( $q['id'], get_post_meta( (int) $row['post_id'], '_multi3d_quote_id' ), 'record linked to the internal id' );
	}
);

test(
	'a quotation without visualizations is valid',
	function () use ( $A ) {
		$q = reserve( $A )->get_data();
		same( 201, store_quote( $A, $q['id'], $q['number'], null, 0 )->get_status(), 'no image' );
		same( 422, call( 'POST', "/multi3d/v1/quotes/{$q['id']}/renderings/1", $A, quote_png( 1 ) )->get_status(), 'no image file to add' );
	}
);

test(
	'only AI photographs are quotation images: a local rendering is refused',
	function () use ( $A ) {
		$q = reserve( $A )->get_data();
		foreach ( array( array( 'view' => 'front' ), array( 'view' => 'front', 'source' => 'rendering' ) ) as $local ) {
			$r = call(
				'PUT',
				"/multi3d/v1/quotes/{$q['id']}",
				$A,
				array(
					'number'             => $q['number'],
					'quote'              => json_encode( array( 'format' => 'multi3d-quote', 'number' => $q['number'], 'total' => 100 ) ),
					'renderings'         => json_encode( array( $local ) ),
					'arrangement_sha256' => str_repeat( 'a', 64 ),
				)
			);
			same( 422, $r->get_status(), 'local rendering refused' );
		}
	}
);

test(
	'a quotation gallery holds 0 to 6 images, each stored once',
	function () use ( $A ) {
		$q = reserve( $A )->get_data();
		same( 422, store_quote( $A, $q['id'], $q['number'], null, 7 )->get_status(), 'seven images' );
		same( 201, store_quote( $A, $q['id'], $q['number'], null, 6 )->get_status(), 'six images' );
		for ( $n = 1; $n <= 6; $n++ ) {
			same( 201, call( 'POST', "/multi3d/v1/quotes/{$q['id']}/renderings/{$n}", $A, "\x89PNG\r\n\x1a\n{$n}" )->get_status(), "image {$n} stored" );
		}
		same( 200, call( 'POST', "/multi3d/v1/quotes/{$q['id']}/renderings/6", $A, "\x89PNG\r\n\x1a\nother" )->get_status(), 'write-once' );
		same( "\x89PNG\r\n\x1a\n6", file_get_contents( multi3d_quote_dir( $q['id'] ) . '/render-6.png' ), 'first file kept' );
	}
);

test(
	'e-mail delivery is a concept: the owner registers it, nothing is ever sent, it is rate-limited',
	function () use ( $A ) {
		global $wpdb;
		$wpdb->query( 'DELETE FROM stub_mail' );
		$q = full_quote( $A );
		same( 422, call( 'POST', "/multi3d/v1/quotes/{$q['id']}/email", $A, array( 'email' => "x@y.pl\r\nBcc: z@w.pl" ) )->get_status(), 'header injection rejected' );
		$r = call( 'POST', "/multi3d/v1/quotes/{$q['id']}/email", $A, array( 'email' => 'klient@example.pl' ) );
		same( 200, $r->get_status(), 'registered' );
		same( array( 'registered' => true, 'sent' => false, 'concept' => true, 'delivery' => 'email' ), $r->get_data(), 'answer says nothing was sent' );
		same( 0, count( mails() ), 'no e-mail sent' );
		for ( $i = 0; $i < 4; $i++ ) {
			call( 'POST', "/multi3d/v1/quotes/{$q['id']}/email", $A, array( 'email' => 'klient@example.pl' ) );
		}
		same( 429, call( 'POST', "/multi3d/v1/quotes/{$q['id']}/email", $A, array( 'email' => 'klient@example.pl' ) )->get_status(), 'rate-limited' );
		same( 0, count( mails() ), 'still no e-mail sent' );
	}
);

// ---------------------------------------------------------------- quotation inquiries

function inquiries( $quote_id = null ) {
	global $wpdb;
	$sql = "SELECT p.* FROM wp_posts p WHERE p.post_type = 'multi3d_enquiry'";
	if ( null !== $quote_id ) {
		$sql .= $wpdb->prepare( " AND p.ID IN (SELECT post_id FROM wp_postmeta WHERE meta_key = '_multi3d_quote_inquiry' AND meta_value = %s)", $quote_id );
	}
	return $wpdb->get_results( $sql );
}

function quote_with_link( $session, &$link ) {
	$tok     = token();
	$link    = "https://konfigurator.test/c/{$tok}";
	$q       = reserve( $session, null, $tok )->get_data();
	$first   = ai_completed_receipt( $session, str_repeat( 'a', 64 ), "\x89PNG\r\n\x1a\nai-1" );
	$receipt = ai_completed_receipt( $session, str_repeat( 'a', 64 ), "\x89PNG\r\n\x1a\nai-2" );
	call(
		'PUT',
		"/multi3d/v1/quotes/{$q['id']}",
		$session,
		array(
			'number'             => $q['number'],
			'quote'              => json_encode(
				array(
					'format'   => 'multi3d-quote',
					'number'   => $q['number'],
					'currency' => 'PLN',
					'total'    => 1234.5,
					'modules'  => array( array( 'moduleId' => 'm1', 'typeId' => 'wardrobe', 'lines' => array( array( 'reference' => 'SKU-1', 'quantity' => 2, 'unitPrice' => 617.25 ) ) ) ),
					'order'    => array( 'arrangement' => array( 'modules' => array( array( 'id' => 'm1' ) ) ) ),
				)
			),
			// Gallery: two accepted AI photographs (each its own size and options).
			'renderings'         => json_encode(
				array(
					array(
						'width'       => 1920,
						'height'      => 1080,
						'view'        => 'front-right',
						'galleryId'   => 'g-1',
						'source'      => 'ai',
						'review'      => 'accepted',
						'enhancement' => array(
							'receiptId' => $first,
							'imageHash' => hash( 'sha256', "\x89PNG\r\n\x1a\nai-1" ),
							'provider'  => 'test-provider',
							'model'     => null,
							'width'     => 2048,
							'height'    => 1152,
						),
					),
					array(
						'width'       => 1920,
						'height'      => 1080,
						'view'        => 'front-left',
						'galleryId'   => 'g-2',
						'source'      => 'ai',
						'review'      => 'accepted',
						'enhancement' => array(
							'receiptId' => $receipt,
							'imageHash' => hash( 'sha256', "\x89PNG\r\n\x1a\nai-2" ),
							'provider' => 'test-provider',
							'model'    => null,
							'width'    => 2048,
							'height'   => 1152,
							'options'  => array( 'timeOfDay' => 'evening', 'lighting' => 'warm', 'roomType' => 'bedroom', 'decor' => 'minimal', 'people' => 'none', 'instructions' => '<b>rośliny</b>' ),
						),
					),
				)
			),
			'arrangement_sha256' => str_repeat( 'a', 64 ),
			'text'               => "MEBEL 1: Szafa (moduł m1)\n   - 2 × SKU-1: 617,25 zł/szt.\nSUMA (brutto): 1 234,50 zł",
			'configuration_url'  => $link,
		)
	);
	call( 'POST', "/multi3d/v1/quotes/{$q['id']}/pdf", $session, '%PDF-1.7 inquiry test' );
	return $q;
}

test(
	'a downloaded quotation is registered as one inquiry with the complete quotation',
	function () use ( $A ) {
		$q = quote_with_link( $A, $link );
		same( 400, call( 'POST', "/multi3d/v1/quotes/{$q['id']}/inquiry", $A, array( 'delivery' => 'fax' ) )->get_status(), 'unknown delivery method' );
		same( 0, count( inquiries( $q['id'] ) ), 'nothing registered by a bad request' );
		$r = call( 'POST', "/multi3d/v1/quotes/{$q['id']}/inquiry", $A, array( 'delivery' => 'pdf' ) );
		same( 201, $r->get_status(), 'registered' );
		same( 'pdf', $r->get_data()['delivery'], 'delivery reported' );
		$posts = inquiries( $q['id'] );
		same( 1, count( $posts ), 'one record' );
		$post = $posts[0];
		$id   = (int) $post['ID'];
		same( 'private', $post['post_status'], 'private record' );
		check( 0 === strpos( $post['post_title'], $q['number'] ), 'titled with the quotation number' );
		same( 'pdf', get_post_meta( $id, '_multi3d_delivery' ), 'delivery method' );
		same( $q['number'], get_post_meta( $id, '_multi3d_enquiry_number' ), 'quotation reference' );
		same( $q['id'], get_post_meta( $id, '_multi3d_quote_id' ), 'quotation id' );
		same( 'quote', get_post_meta( $id, '_multi3d_source' ), 'source' );
		same( $link, get_post_meta( $id, '_multi3d_configuration_url' ), 'verified configuration link' );
		$quote = json_decode( get_post_meta( $id, '_multi3d_quote' ), true );
		same( 1234.5, $quote['total'], 'total value copied' );
		same( 2, $quote['modules'][0]['lines'][0]['quantity'], 'products and quantities copied' );
		same( 'm1', $quote['order']['arrangement']['modules'][0]['id'], 'complete configuration copied' );
		$vis = json_decode( get_post_meta( $id, '_multi3d_visualizations' ), true );
		same( 2, count( $vis['renderings'] ), 'rendering references' );
		same( array( 'g-1', 'g-2' ), array_column( $vis['gallery'], 'gallery_id' ), 'gallery references in gallery order' );
		same( array( 'render-1.png', 'render-2.png' ), array_column( $vis['gallery'], 'file' ), 'gallery files' );
		same( array( 'ai', 'ai' ), array_column( $vis['gallery'], 'source' ), 'how each image was made' );
		same( 2048, $vis['gallery'][1]['width'], 'the AI image has its own size' );
		check( false !== strpos( $post['post_content'], 'Wizualizacja 2 (wygenerowana przez AI – test-provider): uploads/multi3d-quotes/' . $q['id'] . '/render-2.png (2048×1152)' ), 'AI image labelled in the record' );
		check( false === strpos( $post['post_content'], 'rendering z konfiguratora' ), 'no engine rendering' );
		check( false === strpos( $post['post_content'], 'Wizualizacje: brak' ), 'images listed, not "none"' );
		check( false !== strpos( $post['post_content'], 'timeofday: evening' ) && false === strpos( $post['post_content'], '<b>' ), 'AI options listed, sanitized' );
		same( 'quote.pdf', $vis['pdf'], 'PDF reference' );
		check( false !== strpos( $post['post_content'], 'SUMA (brutto): 1 234,50 zł' ), 'readable summary' );
		check( false !== strpos( $post['post_content'], 'render-2.png' ), 'visualizations listed' );
		check( false !== strpos( $post['post_content'], $link ), 'link listed' );

		same( 200, call( 'POST', "/multi3d/v1/quotes/{$q['id']}/inquiry", $A, array( 'delivery' => 'pdf' ) )->get_status(), 'second download: updated' );
		same( 1, count( inquiries( $q['id'] ) ), 'still one record' );
		same( 2, count( json_decode( get_post_meta( $id, '_multi3d_deliveries' ), true ) ), 'both downloads logged' );
	}
);

test(
	'download then e-mail of the same quotation updates one inquiry (delivery "both"); no e-mail is sent',
	function () use ( $A ) {
		global $wpdb;
		$wpdb->query( 'DELETE FROM stub_mail' );
		$q = quote_with_link( $A, $link );
		call( 'POST', "/multi3d/v1/quotes/{$q['id']}/inquiry", $A, array( 'delivery' => 'pdf' ) );
		same( 200, call( 'POST', "/multi3d/v1/quotes/{$q['id']}/email", $A, array( 'email' => 'klient@example.pl' ) )->get_status(), 'registered' );
		same( 0, count( mails() ), 'no e-mail sent' );
		$posts = inquiries( $q['id'] );
		same( 1, count( $posts ), 'no duplicate record' );
		$id = (int) $posts[0]['ID'];
		same( 'both', get_post_meta( $id, '_multi3d_delivery' ), 'delivery both' );
		same( array( 'klient@example.pl' ), json_decode( get_post_meta( $id, '_multi3d_contact' ), true )['emails'], 'customer e-mail' );
		$events = json_decode( get_post_meta( $id, '_multi3d_deliveries' ), true );
		same( array( 'pdf:requested', 'email:concept' ), array_map( fn( $e ) => "{$e['method']}:{$e['status']}", $events ), 'deliveries logged in order' );
		check( false !== strpos( $posts[0]['post_title'], 'klient@example.pl' ), 'customer in the title' );
		check( false !== strpos( $posts[0]['post_content'], 'PDF (pobranie) i e-mail' ), 'delivery in the record' );
		check( false !== strpos( $posts[0]['post_content'], 'wiadomość NIE została wysłana' ), 'the record says no message was sent' );
	}
);

test(
	'an e-mailed quotation alone is registered with delivery "email"',
	function () use ( $A ) {
		global $wpdb;
		$wpdb->query( 'DELETE FROM stub_mail' );
		$q = quote_with_link( $A, $link );
		same( 200, call( 'POST', "/multi3d/v1/quotes/{$q['id']}/email", $A, array( 'email' => 'inny@example.pl' ) )->get_status(), 'registered' );
		same( 200, call( 'POST', "/multi3d/v1/quotes/{$q['id']}/email", $A, array( 'email' => 'drugi@example.pl' ) )->get_status(), 'second address' );
		$posts = inquiries( $q['id'] );
		same( 1, count( $posts ), 'one record' );
		$id = (int) $posts[0]['ID'];
		same( 'email', get_post_meta( $id, '_multi3d_delivery' ), 'delivery email' );
		same( array( 'inny@example.pl', 'drugi@example.pl' ), json_decode( get_post_meta( $id, '_multi3d_contact' ), true )['emails'], 'both addresses kept' );
		same( 0, count( mails() ), 'no e-mail sent' );
	}
);

test(
	'no delivery when the inquiry cannot be registered',
	function () use ( $A ) {
		global $wpdb;
		$wpdb->query( 'DELETE FROM stub_mail' );
		$q = quote_with_link( $A, $link );
		update_option( 'stub_insert_post_fail', 'multi3d_enquiry' );
		$r = call( 'POST', "/multi3d/v1/quotes/{$q['id']}/inquiry", $A, array( 'delivery' => 'pdf' ) );
		same( 500, $r->get_status(), 'PDF registration fails' );
		same( 'inquiry_failed', $r->get_data()['code'], 'error code' );
		same( 500, call( 'POST', "/multi3d/v1/quotes/{$q['id']}/email", $A, array( 'email' => 'klient@example.pl' ) )->get_status(), 'e-mail registration fails' );
		same( 0, count( mails() ), 'no e-mail sent' );
		same( 409, call( 'GET', "/multi3d/v1/quotes/{$q['id']}/pdf", $A )->get_status(), 'stored PDF not handed out' );
		$listed = array_column( call( 'GET', '/multi3d/v1/quotes', $A )->get_data()['quotes'], 'has_pdf', 'id' );
		same( false, $listed[ $q['id'] ], 'not offered in the history' );
		update_option( 'stub_insert_post_fail', false );
		same( 0, count( inquiries( $q['id'] ) ), 'no partial record' );

		// An update that fails (download first, then e-mail) also stops the e-mail.
		same( 201, call( 'POST', "/multi3d/v1/quotes/{$q['id']}/inquiry", $A, array( 'delivery' => 'pdf' ) )->get_status(), 'registered' );
		update_option( 'stub_update_post_fail', true );
		same( 500, call( 'POST', "/multi3d/v1/quotes/{$q['id']}/email", $A, array( 'email' => 'klient@example.pl' ) )->get_status(), 'update fails' );
		update_option( 'stub_update_post_fail', false );
		same( 0, count( mails() ), 'still no e-mail' );

		// A lock held by a concurrent registration that never clears: refused, not duplicated.
		$wpdb->insert( 'wp_options', array( 'option_name' => 'multi3d_lock_quote_' . $q['id'], 'option_value' => (string) ( time() + 60 ) ) );
		$start = microtime( true );
		same( 500, call( 'POST', "/multi3d/v1/quotes/{$q['id']}/inquiry", $A, array( 'delivery' => 'pdf' ) )->get_status(), 'locked: refused' );
		check( microtime( true ) - $start < 10, 'waits only briefly' );
		$wpdb->delete( 'wp_options', array( 'option_name' => 'multi3d_lock_quote_' . $q['id'] ) );
		// A stale lock (crashed request) is taken over.
		$wpdb->insert( 'wp_options', array( 'option_name' => 'multi3d_lock_quote_' . $q['id'], 'option_value' => (string) ( time() - 5 ) ) );
		same( 200, call( 'POST', "/multi3d/v1/quotes/{$q['id']}/inquiry", $A, array( 'delivery' => 'pdf' ) )->get_status(), 'stale lock taken over' );
		same( 1, count( inquiries( $q['id'] ) ), 'one record' );
	}
);

test(
	'an inquiry of a quotation without visualizations says so',
	function () use ( $A ) {
		$q = full_quote_without_images( $A );
		same( 201, call( 'POST', "/multi3d/v1/quotes/{$q['id']}/inquiry", $A, array( 'delivery' => 'pdf' ) )->get_status(), 'registered' );
		$post = inquiries( $q['id'] )[0];
		check( false !== strpos( $post['post_content'], 'Wizualizacje: brak (oferta bez wizualizacji)' ), 'no visualizations stated' );
		$vis = json_decode( get_post_meta( (int) $post['ID'], '_multi3d_visualizations' ), true );
		same( array(), $vis['gallery'], 'no gallery references' );
	}
);

test(
	'a configuration link that is not the quotation\'s own is not stored',
	function () use ( $A ) {
		$q = reserve( $A, null, token() )->get_data();
		call(
			'PUT',
			"/multi3d/v1/quotes/{$q['id']}",
			$A,
			array(
				'number'             => $q['number'],
				'quote'              => json_encode( array( 'format' => 'multi3d-quote', 'number' => $q['number'], 'total' => 1 ) ),
				'renderings'         => json_encode( array() ),
				'arrangement_sha256' => str_repeat( 'a', 64 ),
				'configuration_url'  => 'https://evil.test/c/' . token(),
			)
		);
		$row = rows( 'quotes', "id = '{$q['id']}'" )[0];
		same( 'stored', $row['status'], 'stored' );
		same( '', get_post_meta( (int) $row['post_id'], '_multi3d_configuration_url' ), 'foreign link dropped' );
	}
);

// ---------------------------------------------------------------- shared configurations

test(
	'shared snapshots are read-only by token hash; the answer contains the snapshot only',
	function () use ( $A, $B ) {
		$token = token();
		$made  = call( 'POST', '/multi3d/v1/shares', $A, share_payload( $token, 4321 ) );
		same( 201, $made->get_status(), 'created' );
		same( 401, call( 'POST', '/multi3d/v1/shares', '', share_payload( token() ) )->get_status(), 'creating needs a session' );
		same( 422, call( 'POST', '/multi3d/v1/shares', $A, array( 'token_hash' => hash( 'sha256', token() ), 'snapshot' => '{"format":"other"}', 'schema_version' => 1 ) )->get_status(), 'unknown format rejected' );
		$read = call( 'POST', '/multi3d/v1/shares/lookup', $B, array( 'token_hash' => hash( 'sha256', $token ) ) );
		same( 200, $read->get_status(), 'anyone with the link reads it' );
		same( array( 'snapshot', 'created_at', 'expires_at' ), array_keys( $read->get_data() ), 'no owner, quotation or e-mail data' );
		same( 4321, json_decode( $read->get_data()['snapshot'], true )['arrangement']['room']['width'], 'the stored snapshot' );
		same( 404, call( 'POST', '/multi3d/v1/shares/lookup', $B, array( 'token_hash' => hash( 'sha256', token() ) ) )->get_status(), 'unknown token' );
		same( 404, call( 'POST', '/multi3d/v1/shares/lookup', $B, array( 'token_hash' => 'nothex' ) )->get_status(), 'malformed hash' );
		$row = rows( 'shared_configs', "token_hash = '" . hash( 'sha256', $token ) . "'" )[0];
		same( multi3d_utc_plus_days( 60, $row['created_at'] ), $row['expires_at'], '60 days' );
		check( false === strpos( json_encode( $row ), $token ), 'the plaintext token is not stored' );
	}
);

test(
	'expired links are refused with 410',
	function () use ( $A ) {
		global $wpdb;
		$token = token();
		call( 'POST', '/multi3d/v1/shares', $A, share_payload( $token ) );
		$wpdb->update( multi3d_table( 'shared_configs' ), array( 'expires_at' => '2020-01-01 00:00:00' ), array( 'token_hash' => hash( 'sha256', $token ) ) );
		same( 410, call( 'POST', '/multi3d/v1/shares/lookup', $A, array( 'token_hash' => hash( 'sha256', $token ) ) )->get_status(), 'expired' );
	}
);

test(
	'"send link by e-mail" (concept) is checked for its creator only, sends nothing, stores no address or snapshot',
	function () use ( $A, $B ) {
		global $wpdb;
		$wpdb->query( 'DELETE FROM stub_mail' );
		$token = token();
		call( 'POST', '/multi3d/v1/shares', $A, share_payload( $token ) );
		$link  = "https://configurator.example.pl/c/{$token}";
		$count = count( rows( 'shared_configs' ) );
		$body  = array( 'token_hash' => hash( 'sha256', $token ), 'link' => $link, 'email' => 'odbiorca@example.pl', 'locale' => 'pl' );
		same( 404, call( 'POST', '/multi3d/v1/shares/email', $B, $body )->get_status(), 'another session cannot send it' );
		same( 422, call( 'POST', '/multi3d/v1/shares/email', $A, array_merge( $body, array( 'link' => 'https://evil.example/c/' . token() ) ) )->get_status(), 'the link must be this snapshot' );
		$r = call( 'POST', '/multi3d/v1/shares/email', $A, $body );
		same( 200, $r->get_status(), 'accepted' );
		same( array( 'sent' => false, 'concept' => true ), $r->get_data(), 'answer says nothing was sent' );
		same( 200, call( 'POST', '/multi3d/v1/shares/email', $A, $body )->get_status(), 'retry' );
		same( $count, count( rows( 'shared_configs' ) ), 'no new snapshot per e-mail' );
		same( 0, count( mails() ), 'no e-mail sent' );
		check( false === strpos( json_encode( rows( 'shared_configs' ) ), 'odbiorca@' ), 'the address is not stored' );
	}
);

test(
	'rate-limits sharing per address and per session',
	function () {
		$session = token();
		$codes   = array();
		for ( $i = 0; $i < 21; $i++ ) {
			$codes[] = call( 'POST', '/multi3d/v1/shares', $session, share_payload( token() ), array( 'ip' => '198.51.100.77' ) )->get_status();
		}
		same( 201, $codes[19], '20th accepted' );
		same( 429, $codes[20], '21st refused (per session)' );
	}
);

// ---------------------------------------------------------------- cart hand-off, orders, retention

test(
	'a single-use claim links the order to the quotation; the order keeps its snapshots',
	function () use ( $A ) {
		$q     = full_quote( $A );
		$claim = call( 'POST', "/multi3d/v1/quotes/{$q['id']}/cart-claim", $A )->get_data()['claim'];
		check( (bool) preg_match( MULTI3D_TOKEN_RE, $claim ), 'claim issued' );
		WC()->initialize_session();
		WC()->session->set_customer_session_cookie( true );
		do_action( 'multi3d_cart_request', array( 'quoteNumber' => $q['number'] ) );
		same( null, WC()->session->get( 'multi3d_quote_id' ), 'a quotation number is not accepted' );
		do_action( 'multi3d_cart_request', array( 'quoteClaim' => $claim ) );
		same( $q['id'], WC()->session->get( 'multi3d_quote_id' ), 'claim accepted' );
		same( null, multi3d_take_cart_claim( $claim ), 'claim is single-use' );
		wc_load_cart();
		$result = multi3d_apply_cart_transfer( cart_order( array( array( 'sku' => 'CB-BED-O-140X200-STANDARD', 'quantity' => 1 ) ) ) );
		check( $result['ok'], 'configuration added to the cart' );
		$order = new Stub_Order();
		do_action( 'woocommerce_checkout_create_order', $order );
		same( $q['id'], $order->get_meta( '_multi3d_quote_id' ), 'order linked by id' );
		same( $q['number'], $order->get_meta( '_multi3d_quote_number' ), 'order shows the number' );
		check( false !== strpos( $order->get_meta( '_multi3d_quote' ), '"total":100' ), 'pricing snapshot copied to the order' );
		same( '{"format":"multi3d-arrangement"}', $order->get_meta( '_multi3d_arrangement' ), 'configuration copied to the order' );
		check( false !== strpos( (string) $order->get_meta( '_multi3d_transfers' ), 'module-1:terms' ), 'accepted confirmations kept with the order' );
		$row = rows( 'quotes', "id = '{$q['id']}'" )[0];
		same( array( 'ordered', null ), array( $row['status'], $row['expires_at'] ), 'quotation kept' );
		$share = rows( 'shared_configs', "quote_id = '{$q['id']}'" )[0];
		same( array( 'ordered', null ), array( $share['status'], $share['expires_at'] ), 'its configuration link kept' );
	}
);

test(
	'the cart hand-off accepts only payloads signed by the configurator server, fresh and well-formed',
	function () {
		$json = wp_json_encode( cart_order( array( array( 'sku' => 'CB-BED-O-140X200-STANDARD', 'quantity' => 1 ) ) ) );
		check( is_array( multi3d_verify_cart_payload( $json, sign_cart( $json ) ) ), 'signed payload accepted' );
		check( is_wp_error( multi3d_verify_cart_payload( $json, '' ) ), 'unsigned payload refused' );
		check( is_wp_error( multi3d_verify_cart_payload( $json, sign_cart( $json, str_repeat( 'x', 40 ) ) ) ), 'wrong secret refused' );
		$tampered = str_replace( '"quantity":1', '"quantity":50', $json );
		check( is_wp_error( multi3d_verify_cart_payload( $tampered, sign_cart( $json ) ) ), 'changed quantity refused' );
		$expired = wp_json_encode( cart_order( array( array( 'sku' => 'CB-BED-O-140X200-STANDARD', 'quantity' => 1 ) ), array( 'expiresAt' => time() - 1 ) ) );
		check( is_wp_error( multi3d_verify_cart_payload( $expired, sign_cart( $expired ) ) ), 'expired payload refused' );
		$v1 = wp_json_encode( cart_order( array(), array( 'schemaVersion' => 1 ) ) );
		check( is_wp_error( multi3d_verify_cart_payload( $v1, sign_cart( $v1 ) ) ), 'old unsigned format refused' );
	}
);

test(
	'a transfer adds all lines or none, and each transfer is used once per customer session',
	function () {
		fresh_customer();
		$order = cart_order( array( array( 'sku' => 'CB-BED-O-140X200-STANDARD', 'quantity' => 1 ), array( 'sku' => 'CB-MAT-VS-140X200', 'quantity' => 1, 'note' => 'H3' ) ) );
		$first = multi3d_apply_cart_transfer( $order );
		check( $first['ok'] && ! $first['duplicate'], 'added' );
		same( 2, count( WC()->cart->get_cart() ), 'two lines' );
		$again = multi3d_apply_cart_transfer( $order );
		check( $again['ok'] && $again['duplicate'], 'repeated post is recognised' );
		same( 2, count( WC()->cart->get_cart() ), 'nothing added twice' );
		$other_session = WC()->session->id;
		fresh_customer();
		check( WC()->session->id !== $other_session, 'second customer has an own session' );
		same( 0, count( WC()->cart->get_cart() ), 'and an own empty cart' );
		$stolen = multi3d_apply_cart_transfer( $order );
		check( ! $stolen['ok'], 'another session cannot reuse the transfer' );

		fresh_customer();
		$missing = multi3d_apply_cart_transfer( cart_order( array( array( 'sku' => 'CB-BED-O-140X200-STANDARD', 'quantity' => 1 ), array( 'sku' => 'NO-SUCH-SKU', 'quantity' => 1 ) ) ) );
		check( ! $missing['ok'], 'unknown SKU refuses the transfer' );
		same( 0, count( WC()->cart->get_cart() ), 'and nothing was added' );
		$GLOBALS['stub_refuse_add'] = array( 'CB-MAT-VS-140X200' );
		$refused = multi3d_apply_cart_transfer( cart_order( array( array( 'sku' => 'CB-BED-O-140X200-STANDARD', 'quantity' => 1 ), array( 'sku' => 'CB-MAT-VS-140X200', 'quantity' => 1 ) ) ) );
		unset( $GLOBALS['stub_refuse_add'] );
		check( ! $refused['ok'], 'WooCommerce refusing a line fails the transfer' );
		same( 0, count( WC()->cart->get_cart() ), 'lines already added are removed again' );
	}
);

test(
	'stock is checked for the total quantity, including what is already in the cart',
	function () {
		fresh_customer();
		$four = multi3d_apply_cart_transfer( cart_order( array( array( 'sku' => 'KC-HANDLE-KNOB', 'quantity' => 4 ) ) ) );
		check( $four['ok'], '4 of 6 added' );
		$three = multi3d_apply_cart_transfer( cart_order( array( array( 'sku' => 'KC-HANDLE-KNOB', 'quantity' => 3 ) ) ) );
		check( ! $three['ok'], '4 in cart + 3 more exceeds 6' );
		check( false !== strpos( implode( ' ', $three['errors'] ), '7 required' ), 'message names the total' );
		same( 1, count( WC()->cart->get_cart() ), 'cart unchanged' );
	}
);

test(
	'configurator metadata stays only on complete, unmodified modules; standalone purchases stay possible',
	function () {
		fresh_customer();
		multi3d_apply_cart_transfer( cart_order( array( array( 'sku' => 'CB-BED-O-140X200-STANDARD', 'quantity' => 1 ), array( 'sku' => 'CB-MAT-VS-140X200', 'quantity' => 1 ) ) ) );
		// A standalone purchase of the same product: allowed, without configurator data.
		check( (bool) WC()->cart->add_to_cart( 166, 1 ), 'standalone add allowed' );
		// A forged configurator line through an API (no valid seal).
		WC()->cart->add_to_cart( 134, 1, 0, array(), array( 'multi3d' => array( 'module_id' => 'forged', 'transfer_id' => multi3d_uuid4(), 'lines' => 1, 'token' => str_repeat( 'a', 64 ) ) ) );
		multi3d_enforce_cart_integrity( WC()->cart );
		$sealed = array_filter( WC()->cart->get_cart(), 'multi3d_line_is_sealed' );
		same( 2, count( $sealed ), 'only the two transferred lines are configurator lines' );
		$keys = array_keys( $sealed );
		WC()->cart->cart_contents[ $keys[0] ]['quantity'] = 5;
		multi3d_enforce_cart_integrity( WC()->cart );
		same( 0, count( array_filter( WC()->cart->get_cart(), fn( $i ) => isset( $i['multi3d'] ) ) ), 'a changed quantity drops the metadata of the whole module' );
		same( 4, count( WC()->cart->get_cart() ), 'the products remain in the cart as ordinary items' );

		fresh_customer();
		$r = multi3d_apply_cart_transfer( cart_order( array( array( 'sku' => 'CB-BED-O-140X200-STANDARD', 'quantity' => 1 ), array( 'sku' => 'CB-MAT-VS-140X200', 'quantity' => 1 ) ) ) );
		WC()->cart->remove_cart_item( $r['keys'][0] );
		same( 0, count( WC()->cart->get_cart() ), 'removing one line removes the whole configured module' );
	}
);

test(
	'sales enquiries are stored once per idempotency key, only for the owning session, and never e-mailed',
	function () use ( $A ) {
		global $wpdb;
		update_option( 'admin_email', 'shop-admin@example.com' );
		$key  = multi3d_uuid4();
		$body = array(
			'idempotency_key' => $key,
			'contact'         => array( 'name' => 'Jan Kowalski', 'email' => 'jan@example.com', 'phone' => '600000000' ),
			'share'           => array( 'token_hash' => hash( 'sha256', token() ), 'snapshot' => snapshot_json(), 'schema_version' => 1 ),
			'text'            => "Zapytanie\nOferta: {{quote}}",
			'decision'        => 'sales',
		);
		$before = count( $wpdb->get_results( 'SELECT id FROM stub_mail' ) );
		$first  = call( 'POST', '/multi3d/v1/enquiries', $A, $body );
		same( 201, $first->get_status(), 'enquiry accepted' );
		check( (bool) preg_match( '/^ZP-\d{8}-[A-Z0-9-]{6}$/', $first->get_data()['number'] ), 'enquiry number' );
		same( $before, count( $wpdb->get_results( 'SELECT id FROM stub_mail' ) ), 'no e-mail sent' );
		$posts = $wpdb->get_results( "SELECT ID, post_content FROM wp_posts WHERE post_type = 'multi3d_enquiry' AND post_title LIKE '" . $first->get_data()['number'] . "%'" );
		same( 1, count( $posts ), 'stored as a record' );
		check( false !== strpos( $posts[0]['post_content'], 'Oferta: —' ), 'no quotation reference without an owned quotation' );
		$again = call( 'POST', '/multi3d/v1/enquiries', $A, $body );
		same( array( 200, true ), array( $again->get_status(), $again->get_data()['duplicate'] ), 'retry returns the first enquiry' );
		same( 1, count( $wpdb->get_results( "SELECT ID FROM wp_posts WHERE post_type = 'multi3d_enquiry' AND post_title LIKE '" . $first->get_data()['number'] . "%'" ) ), 'no second record' );
		same( $before, count( $wpdb->get_results( 'SELECT id FROM stub_mail' ) ), 'still no e-mail' );
		same( 401, call( 'POST', '/multi3d/v1/enquiries', '', $body )->get_status(), 'a session is required' );
		$bad          = $body;
		$bad['idempotency_key']     = multi3d_uuid4();
		$bad['contact']['email']    = 'nope';
		same( 422, call( 'POST', '/multi3d/v1/enquiries', $A, $bad )->get_status(), 'invalid contact refused' );
	}
);

test(
	'the daily purge removes expired temporary data and keeps everything ordered',
	function () use ( $A ) {
		global $wpdb;
		$past     = '2020-01-01 00:00:00';
		$expired  = full_quote( $A );
		$ordered  = full_quote( $A );
		$abandon  = reserve( $A )->get_data();
		$token    = token();
		call( 'POST', '/multi3d/v1/shares', $A, share_payload( $token ) );
		$live_tok = token();
		call( 'POST', '/multi3d/v1/shares', $A, share_payload( $live_tok ) );
		$quotes = multi3d_table( 'quotes' );
		$wpdb->update( $quotes, array( 'expires_at' => $past ), array( 'id' => $expired['id'] ) );
		$wpdb->update( $quotes, array( 'status' => 'ordered', 'expires_at' => null, 'created_at' => $past ), array( 'id' => $ordered['id'] ) );
		$wpdb->update( multi3d_table( 'shared_configs' ), array( 'status' => 'ordered', 'expires_at' => null ), array( 'quote_id' => $ordered['id'] ) );
		$wpdb->update( $quotes, array( 'expires_at' => $past ), array( 'id' => $abandon['id'] ) );
		$wpdb->update( multi3d_table( 'shared_configs' ), array( 'expires_at' => $past ), array( 'token_hash' => hash( 'sha256', $token ) ) );
		$post_id = (int) rows( 'quotes', "id = '{$expired['id']}'" )[0]['post_id'];
		// An unreferenced file directory, two days old.
		$orphan = multi3d_ensure_quote_dir( multi3d_uuid4() );
		touch( $orphan, time() - 2 * DAY_IN_SECONDS );
		// A legacy quotation past its 60 days.
		$legacy = wp_insert_post( array( 'post_type' => 'multi3d_quote', 'post_status' => 'private', 'post_title' => 'OF-20250101-WXYZ' ) );
		update_post_meta( $legacy, '_multi3d_quote_status', 'temporary' );
		update_post_meta( $legacy, '_multi3d_quote_expires', time() - 10 );

		do_action( 'multi3d_purge_quotes' );

		same( 0, count( rows( 'quotes', "id = '{$expired['id']}'" ) ), 'expired quotation removed' );
		same( 0, count( rows( 'shared_configs', "quote_id = '{$expired['id']}'" ) ), 'with its configuration link' );
		same( '', get_post_type( $post_id ) ?? '', 'and its record' );
		check( ! file_exists( multi3d_quote_dir( $expired['id'] ) . '/quote.pdf' ), 'and its files' );
		same( 0, count( rows( 'quotes', "id = '{$abandon['id']}'" ) ), 'abandoned reservation removed' );
		same( 0, count( rows( 'shared_configs', "token_hash = '" . hash( 'sha256', $token ) . "'" ) ), 'expired shared link removed' );
		same( 1, count( rows( 'shared_configs', "token_hash = '" . hash( 'sha256', $live_tok ) . "'" ) ), 'live shared link kept' );
		same( 1, count( rows( 'quotes', "id = '{$ordered['id']}'" ) ), 'ordered quotation kept' );
		same( 1, count( rows( 'shared_configs', "quote_id = '{$ordered['id']}'" ) ), 'its link kept' );
		check( file_exists( multi3d_quote_dir( $ordered['id'] ) . '/quote.pdf' ), 'its PDF kept' );
		check( ! is_dir( $orphan ), 'orphaned directory removed' );
		same( '', get_post_type( $legacy ) ?? '', 'expired legacy quotation removed' );
	}
);

// ---------------------------------------------------------------- AI generation ledger (no limits)

function ai_payload( array $override = array() ) {
	return array_merge(
		array(
			'dedup_key'          => hash( 'sha256', token() ),
			'model'              => 'gpt-image-2.6-sunburst',
			'preset'             => 'economy',
			'quality'            => 'low',
			'size'               => '1280x720',
			'prompt_version'     => 'p1-0123456789abcdef',
			'context_hash'       => str_repeat( 'c', 64 ),
			'source_hash'        => str_repeat( 'b', 64 ),
			'arrangement_sha256' => str_repeat( 'a', 64 ),
			'reservation_micro'  => 104670,
			'estimate_micro'     => 37795,
			'rate_version'       => 'openai-gpt-image-2.6-sunburst-2026-11-30',
		),
		$override
	);
}

function ai_reserve( $session, array $override = array(), $ip = '198.51.100.10' ) {
	return call( 'POST', '/multi3d/v1/ai/reserve', $session, ai_payload( $override ), array( 'ip' => $ip ) );
}

function ai_settle( $session, $id, array $body ) {
	return call( 'POST', "/multi3d/v1/ai/{$id}/settle", $session, $body );
}

function ai_row( $id ) {
	return rows( 'ai_ledger', "id = '{$id}'" )[0] ?? null;
}

/** Fixture: a completed generation of `$session` for `$arrangement` whose result is `$png` (receipt id). */
function ai_completed_receipt( $session, $arrangement, $png ) {
	global $wpdb;
	$id = multi3d_uuid4();
	$wpdb->insert(
		'wp_multi3d_ai_ledger',
		array(
			'id'                 => $id,
			'owner_hash'         => hash( 'sha256', $session ),
			'ip_hash'            => str_repeat( '0', 64 ),
			'dedup_key'          => hash( 'sha256', token() ),
			'status'             => 'completed',
			'model'              => 'gpt-image-2.6-sunburst',
			'preset'             => 'economy',
			'quality'            => 'low',
			'size'               => '1280x720',
			'prompt_version'     => 'p1-0123456789abcdef',
			'context_hash'       => str_repeat( 'c', 64 ),
			'source_hash'        => str_repeat( 'b', 64 ),
			'arrangement_sha256' => $arrangement,
			'rate_version'       => 'test',
			'reserved_micro'     => 104670,
			'estimate_micro'     => 37795,
			'cost_micro'         => 31000,
			'result_hash'        => hash( 'sha256', $png ),
			'created_at'         => multi3d_now_utc(),
		)
	);
	return $id;
}

test(
	'no spending or rate limits: many generations, sessions and addresses are all accepted',
	function () {
		$s = token();
		for ( $i = 0; $i < 6; $i++ ) {
			$r = ai_reserve( $s, array( 'reservation_micro' => 900000 ) );
			same( 201, $r->get_status(), "generation {$i} of one session accepted" );
			ai_settle( $s, $r->get_data()['id'], array( 'status' => 'completed', 'cost_micro' => 30000, 'result_hash' => hash( 'sha256', (string) $i ) ) );
		}
		same( false, array_key_exists( 'allowance', ai_reserve( token() )->get_data() ), 'no allowance is reported' );
		same( 401, call( 'POST', '/multi3d/v1/ai/reserve', '', ai_payload() )->get_status(), 'a guest session is still required' );
		same( 400, ai_reserve( token(), array( 'reservation_micro' => 0.5 ) )->get_status(), 'integer money only' );
	}
);

test(
	'the exact request is stored with its ledger entry, only when it matches the recorded hashes',
	function () {
		$s       = token();
		$scene   = '{"schema":"multi3d-scene","version":1}';
		$context = '{"prompt":"=== 1. IMMUTABLE","api":{"model":"gpt-image-2.6-sunburst"}}';
		$id      = ai_reserve( $s, array( 'source_hash' => hash( 'sha256', $scene ), 'context_hash' => hash( 'sha256', $context ) ) )->get_data()['id'];
		$route   = "/multi3d/v1/ai/{$id}/request";
		same( 404, call( 'GET', $route, $s )->get_status(), 'nothing stored yet' );
		same( 422, call( 'POST', $route, $s, array( 'scene' => $scene . ' ', 'context' => $context ) )->get_status(), 'a different scene is refused' );
		same( 422, call( 'POST', $route, $s, array( 'scene' => $scene, 'context' => $context . ' ' ) )->get_status(), 'a different prompt is refused' );
		same( 400, call( 'POST', $route, $s, array( 'scene' => str_repeat( 'x', 262145 ), 'context' => $context ) )->get_status(), 'size bounded' );
		same( 404, call( 'POST', $route, token(), array( 'scene' => $scene, 'context' => $context ) )->get_status(), 'another session cannot store it' );
		same( 201, call( 'POST', $route, $s, array( 'scene' => $scene, 'context' => $context ) )->get_status(), 'stored' );
		$doc = call( 'GET', $route, $s )->get_data();
		same( '=== 1. IMMUTABLE', $doc['prompt'], 'prompt readable' );
		same( array( 'model' => 'gpt-image-2.6-sunburst' ), $doc['api'], 'API parameters readable' );
		same( 'multi3d-scene', $doc['scene']['schema'], 'scene readable' );
		same( hash( 'sha256', $scene ), $doc['scene_sha256'], 'scene hash of the ledger entry' );
		same( 404, call( 'GET', $route, token() )->get_status(), 'another session cannot read it' );
	}
);

test(
	'duplicate clicks attach to the request in flight; an identical completed request reuses its result',
	function () {
		$s     = token();
		$first = ai_reserve( $s, array( 'dedup_key' => str_repeat( '1', 64 ) ) );
		same( 201, $first->get_status(), 'reserved' );
		$id  = $first->get_data()['id'];
		$dup = ai_reserve( $s, array( 'dedup_key' => str_repeat( '1', 64 ) ) );
		same( 409, $dup->get_status(), 'a duplicate click attaches to the request in flight' );
		same( $id, $dup->get_data()['id'], 'same reservation reported' );
		same( 201, ai_reserve( $s, array( 'dedup_key' => str_repeat( '2', 64 ) ) )->get_status(), 'a different request of the same session runs' );

		$png = "\x89PNG\r\n\x1a\n" . 'enhanced';
		same( 200, ai_settle( $s, $id, array( 'status' => 'completed', 'cost_micro' => 31234, 'cost_basis' => 'detailed', 'usage' => array( 'totalTokens' => 3100 ), 'request_id' => 'req_123', 'duration_ms' => 21000, 'width' => 1280, 'height' => 720, 'result_hash' => hash( 'sha256', $png ) ) )->get_status(), 'settled' );
		same( 409, ai_settle( $s, $id, array( 'status' => 'released' ) )->get_status(), 'settled once' );
		same( 422, call( 'POST', "/multi3d/v1/ai/{$id}/result", $s, $png . 'x' )->get_status(), 'a result must be exactly the settled image' );
		same( 201, call( 'POST', "/multi3d/v1/ai/{$id}/result", $s, $png )->get_status(), 'result stored' );
		same( 404, call( 'POST', "/multi3d/v1/ai/{$id}/result", token(), $png )->get_status(), 'another session cannot touch it' );

		$again = ai_reserve( $s, array( 'dedup_key' => str_repeat( '1', 64 ) ) );
		same( 'completed', $again->get_data()['result'], 'an identical request reuses the completed result' );
		same( hash( 'sha256', $png ), $again->get_data()['receipt']['result_hash'], 'receipt of the stored image' );
		same( 2, count( rows( 'ai_ledger', "owner_hash = '" . hash( 'sha256', $s ) . "'" ) ), 'no row for the reuse' );

		$usage = call( 'GET', '/multi3d/v1/ai/usage', $s )->get_data();
		same( 2, $usage['attempts'], 'attempts' );
		same( 1, $usage['successful'], 'successful' );
		same( 3100, $usage['reported_tokens'], 'reported tokens' );
		same( 31234, $usage['calculated_cost_micro'], 'calculated cost (µUSD)' );
		same( false, array_key_exists( 'allowance', $usage ), 'no allowance' );
	}
);

test(
	'unknown outcomes are recorded as unknown (never as zero cost); stale reservations become unresolved',
	function () {
		global $wpdb;
		$s  = token();
		$id = ai_reserve( $s, array( 'dedup_key' => str_repeat( '6', 64 ) ) )->get_data()['id'];
		same( 200, ai_settle( $s, $id, array( 'status' => 'unresolved', 'error' => 'provider_timeout' ) )->get_status(), 'timeout recorded as unresolved' );
		same( 201, ai_reserve( $s, array( 'dedup_key' => str_repeat( '6', 64 ) ) )->get_status(), 'the customer may try again manually' );
		$usage = call( 'GET', '/multi3d/v1/ai/usage', $s )->get_data();
		same( 1, $usage['unknown_usage'], 'unknown usage reported as unknown' );
		same( 0, $usage['calculated_cost_micro'], 'not counted as a zero-cost success' );
		check( multi3d_ai_resolve( $id, 'released' ), 'an administrator can resolve it' );
		same( 'released', ai_row( $id )['status'], 'released' );
		$stale = ai_reserve( token() )->get_data()['id'];
		$wpdb->update( 'wp_multi3d_ai_ledger', array( 'created_at' => gmdate( 'Y-m-d H:i:s', time() - 3600 ) ), array( 'id' => $stale ) );
		ai_reserve( token() ); // sweeps
		same( 'unresolved', ai_row( $stale )['status'], 'a reservation never settled becomes unresolved' );
	}
);

test(
	'the ledger refuses (fails closed) while its lock cannot be taken',
	function () {
		global $wpdb;
		$wpdb->insert( 'wp_options', array( 'option_name' => 'multi3d_lock_ai_budget', 'option_value' => (string) ( time() + 60 ) ) );
		$r = ai_reserve( token() );
		same( 503, $r->get_status(), 'refused' );
		same( 'budget_unavailable', $r->get_data()['code'], 'reported as unavailable' );
		$wpdb->delete( 'wp_options', array( 'option_name' => 'multi3d_lock_ai_budget' ) );
	}
);

test(
	'a quotation accepts an AI image only with its verified receipt and exactly its image',
	function () {
		$s     = token();
		$png   = "\x89PNG\r\n\x1a\n" . 'accepted-ai';
		$sha   = str_repeat( 'e', 64 );
		$id    = ai_completed_receipt( $s, $sha, $png );
		$q     = reserve( $s, $sha )->get_data();
		$store = function ( array $ai ) use ( $s, $q, $sha ) {
			return call(
				'PUT',
				"/multi3d/v1/quotes/{$q['id']}",
				$s,
				array(
					'number'             => $q['number'],
					'quote'              => json_encode( array( 'format' => 'multi3d-quote', 'number' => $q['number'], 'total' => 100 ) ),
					'renderings'         => json_encode( array( $ai ) ),
					'arrangement_sha256' => $sha,
				)
			);
		};
		$ai = array( 'view' => 'front', 'source' => 'ai', 'review' => 'accepted', 'enhancement' => array( 'receiptId' => $id, 'imageHash' => hash( 'sha256', $png ) ) );
		same( 422, $store( array_merge( $ai, array( 'review' => 'pending' ) ) )->get_status(), 'a pending AI image is refused' );
		same( 422, $store( array_merge( $ai, array( 'review' => null ) ) )->get_status(), 'an unreviewed AI image is refused' );
		same( 422, $store( array_merge( $ai, array( 'enhancement' => array( 'receiptId' => $id, 'imageHash' => str_repeat( 'f', 64 ) ) ) ) )->get_status(), 'another image than the receipt\'s is refused' );
		$foreign = ai_completed_receipt( token(), $sha, $png );
		same( 422, $store( array_merge( $ai, array( 'enhancement' => array( 'receiptId' => $foreign, 'imageHash' => hash( 'sha256', $png ) ) ) ) )->get_status(), 'another session\'s receipt is refused' );
		$other = ai_completed_receipt( $s, str_repeat( 'd', 64 ), $png );
		same( 422, $store( array_merge( $ai, array( 'enhancement' => array( 'receiptId' => $other, 'imageHash' => hash( 'sha256', $png ) ) ) ) )->get_status(), 'a receipt of another configuration is refused' );
		same( 201, $store( $ai )->get_status(), 'accepted AI image with its receipt stored' );
		same( 422, call( 'POST', "/multi3d/v1/quotes/{$q['id']}/renderings/1", $s, $png . 'tampered' )->get_status(), 'the uploaded file must be the receipt\'s image' );
		same( 201, call( 'POST', "/multi3d/v1/quotes/{$q['id']}/renderings/1", $s, $png )->get_status(), 'exact image stored' );
	}
);

echo "\n{$passed} checks passed, {$failures} failed\n";
@unlink( $db );
exit( $failures > 0 ? 1 : 0 );
