<?php
/**
 * Ledger of paid AI image enhancements (quotation gallery of the configurator). BFF-only endpoints
 * (includes/bff.php): every call is signed by the configurator's server and carries the guest session.
 *
 * One row per generation attempt in the table multi3d_ai_ledger (not a post type): what was requested,
 * the reported usage and calculated cost, and the receipt an accepted AI image is verified against when a
 * quotation is stored. There are NO spending or rate limits (removed for this short-lived test project);
 * the only checks are against paying twice for the same thing, under one database lock:
 *
 * - POST /multi3d/v1/ai/reserve        {dedup_key, model, preset, quality, size, prompt_version, context_hash,
 *                                      source_hash, arrangement_sha256, reservation_micro, estimate_micro,
 *                                      rate_version} → {result: "reserved", id}
 *                                      | {result: "completed", receipt} (identical completed generation of the
 *                                      session: reuse) | 409 generation_in_progress (identical request running)
 *                                      | 503 budget_unavailable (ledger not writable).
 * - POST /multi3d/v1/ai/<id>/settle    {status: completed|unresolved|released, usage, cost_micro, cost_basis,
 *                                      request_id, duration_ms, width, height, result_hash, error}.
 * - POST /multi3d/v1/ai/<id>/result    the result PNG (its SHA-256 must be the settled result_hash).
 * - GET  /multi3d/v1/ai/<id>/result    the stored result PNG (owner only; kept two days for reuse).
 * - GET  /multi3d/v1/ai/usage          the session's attempts, usage and calculated cost.
 *
 * Statuses: reserved (in flight) → completed (image received; cost from reported usage, or unknown) |
 * unresolved (outcome or usage unknown: shown as such until an administrator resolves it) | released
 * (nothing was sent). Reservations older than MULTI3D_AI_STALE_MINUTES still "reserved" become
 * unresolved. Money is integer micro-USD.
 *
 * @package multi3d
 */

defined( 'ABSPATH' ) || exit;

const MULTI3D_AI_STALE_MINUTES     = 15;
const MULTI3D_AI_MAX_RESULT_BYTES  = 16777216;
const MULTI3D_AI_RESULT_KEEP_HOURS = 48;
/** Largest stored request (scene JSON + prompt and API parameters). */
const MULTI3D_AI_MAX_REQUEST_BYTES = 262144;
const MULTI3D_AI_STATUSES          = array( 'reserved', 'completed', 'unresolved', 'released' );

function multi3d_ai_table() {
	return multi3d_table( 'ai_ledger' );
}

function multi3d_ai_install_schema() {
	global $wpdb;
	require_once ABSPATH . 'wp-admin/includes/upgrade.php';
	$table   = multi3d_ai_table();
	$charset = $wpdb->get_charset_collate();
	dbDelta(
		"CREATE TABLE {$table} (
  id char(36) NOT NULL,
  owner_hash char(64) NOT NULL,
  ip_hash char(64) NOT NULL,
  dedup_key char(64) NOT NULL,
  status varchar(16) NOT NULL,
  model varchar(64) NOT NULL,
  preset varchar(16) NOT NULL,
  quality varchar(16) NOT NULL,
  size varchar(16) NOT NULL,
  prompt_version varchar(40) NOT NULL,
  context_hash char(64) NOT NULL,
  source_hash char(64) NOT NULL,
  arrangement_sha256 char(64) NOT NULL,
  rate_version varchar(64) NOT NULL,
  reserved_micro bigint(20) NOT NULL,
  estimate_micro bigint(20) NOT NULL,
  cost_micro bigint(20) DEFAULT NULL,
  cost_basis varchar(16) DEFAULT NULL,
  usage_json text DEFAULT NULL,
  request_id varchar(128) DEFAULT NULL,
  duration_ms int(11) DEFAULT NULL,
  width int(11) DEFAULT NULL,
  height int(11) DEFAULT NULL,
  result_hash char(64) DEFAULT NULL,
  error varchar(64) DEFAULT NULL,
  resolution varchar(32) DEFAULT NULL,
  created_at datetime NOT NULL,
  settled_at datetime DEFAULT NULL,
  PRIMARY KEY  (id),
  KEY owner_dedup (owner_hash,dedup_key),
  KEY status_created (status,created_at),
  KEY ip_created (ip_hash,created_at)
) ENGINE=InnoDB {$charset};"
	);
}

/** The amount of a row for the totals (µUSD): actual cost when known, else the reservation. */
function multi3d_ai_committed_sql() {
	return "CASE status WHEN 'released' THEN 0 WHEN 'completed' THEN COALESCE(cost_micro, reserved_micro) ELSE reserved_micro END";
}

function multi3d_ai_results_dir() {
	$uploads = wp_upload_dir();
	$dir     = trailingslashit( $uploads['basedir'] ) . 'multi3d-ai';
	if ( wp_mkdir_p( $dir ) && ! file_exists( $dir . '/.htaccess' ) ) {
		file_put_contents( $dir . '/.htaccess', "Require all denied\nDeny from all\n" ); // phpcs:ignore WordPress.WP.AlternativeFunctions
		file_put_contents( $dir . '/index.php', "<?php // Silence.\n" ); // phpcs:ignore WordPress.WP.AlternativeFunctions
	}
	return $dir;
}

function multi3d_ai_owned_row( $id, $owner ) {
	global $wpdb;
	if ( null === $owner || ! preg_match( MULTI3D_UUID_RE, (string) $id ) ) {
		return null;
	}
	$table = multi3d_ai_table();
	$row   = $wpdb->get_row( $wpdb->prepare( "SELECT * FROM {$table} WHERE id = %s", $id ), ARRAY_A ); // phpcs:ignore WordPress.DB.PreparedSQL.InterpolatedNotPrepared
	return $row && hash_equals( (string) $row['owner_hash'], $owner ) ? $row : null;
}

function multi3d_ai_receipt( array $row ) {
	return array(
		'id'                 => $row['id'],
		'status'             => $row['status'],
		'model'              => $row['model'],
		'preset'             => $row['preset'],
		'prompt_version'     => $row['prompt_version'],
		'source_hash'        => $row['source_hash'],
		'arrangement_sha256' => $row['arrangement_sha256'],
		'result_hash'        => $row['result_hash'],
		'cost_micro'         => null === $row['cost_micro'] ? null : (int) $row['cost_micro'],
		'usage'              => null === $row['usage_json'] ? null : json_decode( $row['usage_json'], true ),
		'width'              => null === $row['width'] ? null : (int) $row['width'],
		'height'             => null === $row['height'] ? null : (int) $row['height'],
	);
}

/** Reservations still "reserved" after MULTI3D_AI_STALE_MINUTES: outcome unknown, shown as unresolved. */
function multi3d_ai_sweep_stale() {
	global $wpdb;
	$table = multi3d_ai_table();
	$wpdb->query(
		$wpdb->prepare(
			"UPDATE {$table} SET status = 'unresolved', error = 'stale_reservation' WHERE status = 'reserved' AND created_at < %s", // phpcs:ignore WordPress.DB.PreparedSQL.InterpolatedNotPrepared
			gmdate( 'Y-m-d H:i:s', time() - MULTI3D_AI_STALE_MINUTES * MINUTE_IN_SECONDS )
		)
	);
}

function multi3d_rest_ai_reserve( WP_REST_Request $request ) {
	global $wpdb;
	$owner = multi3d_bff_owner( $request );
	if ( null === $owner ) {
		return multi3d_error( 'no_session', 401 );
	}
	$b    = $request->get_json_params();
	$b    = is_array( $b ) ? $b : array();
	$hash = function ( $key ) use ( $b ) {
		return preg_match( MULTI3D_HASH_RE, (string) ( $b[ $key ] ?? '' ) ) ? (string) $b[ $key ] : null;
	};
	$text = function ( $key, $re ) use ( $b ) {
		return is_string( $b[ $key ] ?? null ) && preg_match( $re, $b[ $key ] ) ? $b[ $key ] : null;
	};
	$row = array(
		'dedup_key'          => $hash( 'dedup_key' ),
		'context_hash'       => $hash( 'context_hash' ),
		'source_hash'        => $hash( 'source_hash' ),
		'arrangement_sha256' => $hash( 'arrangement_sha256' ),
		'model'              => $text( 'model', '/^[a-z0-9][a-z0-9.:-]{1,63}$/' ),
		'preset'             => $text( 'preset', '/^(economy|standard|detail)$/' ),
		'quality'            => $text( 'quality', '/^(low|medium|high)$/' ),
		'size'               => $text( 'size', '/^\d{3,4}x\d{3,4}$/' ),
		'prompt_version'     => $text( 'prompt_version', '/^p1-[0-9a-f]{16}$/' ),
		'rate_version'       => $text( 'rate_version', '/^[a-z0-9.-]{1,64}$/' ),
	);
	$reservation = is_int( $b['reservation_micro'] ?? null ) ? $b['reservation_micro'] : -1;
	$estimate    = is_int( $b['estimate_micro'] ?? null ) ? $b['estimate_micro'] : -1;
	if ( in_array( null, $row, true ) || $reservation <= 0 || $estimate < 0 ) {
		return multi3d_error( 'invalid_request', 400 );
	}
	$lock = multi3d_acquire_lock( 'ai_budget' );
	if ( null === $lock ) {
		return multi3d_error( 'budget_unavailable', 503 ); // Fail closed.
	}
	try {
		$table = multi3d_ai_table();
		multi3d_ai_sweep_stale();
		// Deduplication within the session: never pay twice for the same request.
		$previous = $wpdb->get_row( $wpdb->prepare( "SELECT * FROM {$table} WHERE owner_hash = %s AND dedup_key = %s ORDER BY created_at DESC LIMIT 1", $owner, $row['dedup_key'] ), ARRAY_A ); // phpcs:ignore WordPress.DB.PreparedSQL.InterpolatedNotPrepared
		if ( $previous ) {
			if ( 'completed' === $previous['status'] && ! empty( $previous['result_hash'] ) && file_exists( multi3d_ai_results_dir() . '/' . $previous['id'] . '.png' ) ) {
				return multi3d_json( array( 'result' => 'completed', 'receipt' => multi3d_ai_receipt( $previous ) ) );
			}
			if ( 'reserved' === $previous['status'] ) {
				return multi3d_json( array( 'code' => 'generation_in_progress', 'id' => $previous['id'] ), 409 );
			}
		}
		$ip_hash  = hash( 'sha256', 'multi3d-ai|' . multi3d_bff_client_ip( $request ) );
		$id       = multi3d_uuid4();
		$inserted = $wpdb->insert(
			$table,
			array_merge(
				$row,
				array(
					'id'             => $id,
					'owner_hash'     => $owner,
					'ip_hash'        => $ip_hash,
					'status'         => 'reserved',
					'reserved_micro' => $reservation,
					'estimate_micro' => $estimate,
					'created_at'     => multi3d_now_utc(),
				)
			)
		);
		if ( false === $inserted ) {
			return multi3d_error( 'budget_unavailable', 503 );
		}
		return multi3d_json(
			array(
				'result' => 'reserved',
				'id'     => $id,
			),
			201
		);
	} finally {
		multi3d_release_lock( $lock );
	}
}

function multi3d_rest_ai_settle( WP_REST_Request $request ) {
	global $wpdb;
	$row = multi3d_ai_owned_row( $request['id'], multi3d_bff_owner( $request ) );
	if ( ! $row ) {
		return multi3d_error( 'not_found', 404 );
	}
	// Only an open reservation is settled (a reservation swept as stale may still receive its outcome).
	if ( ! in_array( $row['status'], array( 'reserved', 'unresolved' ), true ) || ( 'unresolved' === $row['status'] && null !== $row['settled_at'] ) ) {
		return multi3d_error( 'already_settled', 409 );
	}
	$b      = $request->get_json_params();
	$b      = is_array( $b ) ? $b : array();
	$status = (string) ( $b['status'] ?? '' );
	if ( ! in_array( $status, array( 'completed', 'unresolved', 'released' ), true ) ) {
		return multi3d_error( 'invalid_request', 400 );
	}
	$int        = fn( $key ) => is_int( $b[ $key ] ?? null ) && $b[ $key ] >= 0 ? $b[ $key ] : null;
	$usage      = is_array( $b['usage'] ?? null ) ? wp_json_encode( $b['usage'] ) : null;
	$result     = preg_match( MULTI3D_HASH_RE, (string) ( $b['result_hash'] ?? '' ) ) ? (string) $b['result_hash'] : null;
	$basis      = in_array( $b['cost_basis'] ?? '', array( 'detailed', 'aggregate', 'unknown' ), true ) ? $b['cost_basis'] : 'unknown';
	$request_id = is_string( $b['request_id'] ?? null ) ? substr( preg_replace( '/[^A-Za-z0-9_.:-]/', '', $b['request_id'] ), 0, 128 ) : null;
	$error      = is_string( $b['error'] ?? null ) ? substr( preg_replace( '/[^a-z0-9_]/', '', $b['error'] ), 0, 64 ) : null;
	$wpdb->update(
		multi3d_ai_table(),
		array(
			'status'      => $status,
			'cost_micro'  => $int( 'cost_micro' ),
			'cost_basis'  => $basis,
			'usage_json'  => null !== $usage && strlen( $usage ) <= 4096 ? $usage : null,
			'request_id'  => $request_id,
			'duration_ms' => $int( 'duration_ms' ),
			'width'       => $int( 'width' ),
			'height'      => $int( 'height' ),
			'result_hash' => 'completed' === $status ? $result : null,
			'error'       => $error,
			'settled_at'  => multi3d_now_utc(),
		),
		array( 'id' => $row['id'] )
	);
	return multi3d_json( array( 'settled' => true ) );
}

function multi3d_rest_ai_store_result( WP_REST_Request $request ) {
	$row = multi3d_ai_owned_row( $request['id'], multi3d_bff_owner( $request ) );
	if ( ! $row || 'completed' !== $row['status'] || empty( $row['result_hash'] ) ) {
		return multi3d_error( 'not_found', 404 );
	}
	$bytes = (string) $request->get_body();
	if ( strlen( $bytes ) > MULTI3D_AI_MAX_RESULT_BYTES || 0 !== strpos( $bytes, "\x89PNG\r\n\x1a\n" ) || ! hash_equals( $row['result_hash'], hash( 'sha256', $bytes ) ) ) {
		return multi3d_error( 'invalid_image', 422 );
	}
	$file = multi3d_ai_results_dir() . '/' . $row['id'] . '.png';
	if ( ! file_exists( $file ) && false === file_put_contents( $file, $bytes ) ) { // phpcs:ignore WordPress.WP.AlternativeFunctions
		return multi3d_error( 'storage_failed', 500 );
	}
	return multi3d_json( array( 'stored' => true ), 201 );
}

/**
 * Stores exactly what was sent to the provider, for inspection of the result: the canonical scene JSON and
 * the context (assembled prompt + API parameters). Both must match the hashes recorded at reservation
 * (source_hash, context_hash), so the file is provably the request of this ledger entry. Write-once.
 */
function multi3d_rest_ai_store_request( WP_REST_Request $request ) {
	$row = multi3d_ai_owned_row( $request['id'], multi3d_bff_owner( $request ) );
	if ( ! $row ) {
		return multi3d_error( 'not_found', 404 );
	}
	$b       = $request->get_json_params();
	$scene   = is_array( $b ) && isset( $b['scene'] ) && is_string( $b['scene'] ) ? $b['scene'] : null;
	$context = is_array( $b ) && isset( $b['context'] ) && is_string( $b['context'] ) ? $b['context'] : null;
	if ( null === $scene || null === $context || strlen( $scene ) + strlen( $context ) > MULTI3D_AI_MAX_REQUEST_BYTES ) {
		return multi3d_error( 'invalid_request', 400 );
	}
	if ( ! hash_equals( $row['source_hash'], hash( 'sha256', $scene ) ) || ! hash_equals( $row['context_hash'], hash( 'sha256', $context ) ) ) {
		return multi3d_error( 'request_mismatch', 422 );
	}
	$file = multi3d_ai_results_dir() . '/' . $row['id'] . '.request.json';
	if ( ! file_exists( $file ) && false === file_put_contents( $file, wp_json_encode( array( 'scene' => $scene, 'context' => $context ) ) ) ) { // phpcs:ignore WordPress.WP.AlternativeFunctions
		return multi3d_error( 'storage_failed', 500 );
	}
	return multi3d_json( array( 'stored' => true ), 201 );
}

/** The stored request of a ledger entry as readable JSON (scene and API parameters decoded), or null. */
function multi3d_ai_request_document( array $row ) {
	$file = multi3d_ai_results_dir() . '/' . $row['id'] . '.request.json';
	$raw  = file_exists( $file ) ? json_decode( (string) file_get_contents( $file ), true ) : null; // phpcs:ignore WordPress.WP.AlternativeFunctions
	if ( ! is_array( $raw ) || ! isset( $raw['scene'], $raw['context'] ) ) {
		return null;
	}
	$context = json_decode( $raw['context'], true );
	return array(
		'id'             => $row['id'],
		'created_at'     => $row['created_at'],
		'status'         => $row['status'],
		'prompt_version' => $row['prompt_version'],
		'scene_sha256'   => $row['source_hash'],
		'context_sha256' => $row['context_hash'],
		'api'            => is_array( $context ) && isset( $context['api'] ) ? $context['api'] : null,
		'prompt'         => is_array( $context ) && isset( $context['prompt'] ) ? $context['prompt'] : null,
		'scene'          => json_decode( $raw['scene'], true ),
	);
}

function multi3d_rest_ai_get_request( WP_REST_Request $request ) {
	$row = multi3d_ai_owned_row( $request['id'], multi3d_bff_owner( $request ) );
	$doc = $row ? multi3d_ai_request_document( $row ) : null;
	return $doc ? multi3d_json( $doc ) : multi3d_error( 'not_found', 404 );
}

function multi3d_rest_ai_get_result( WP_REST_Request $request ) {
	$row  = multi3d_ai_owned_row( $request['id'], multi3d_bff_owner( $request ) );
	$file = $row ? multi3d_ai_results_dir() . '/' . $row['id'] . '.png' : '';
	if ( ! $row || 'completed' !== $row['status'] || ! file_exists( $file ) ) {
		return multi3d_error( 'not_found', 404 );
	}
	return new WP_REST_Response( array( '__multi3d_png' => $file ), 200 );
}

/** Serves multi3d_rest_ai_get_result as raw PNG bytes. */
add_filter(
	'rest_pre_serve_request',
	function ( $served, $result, $request ) {
		$data = $result instanceof WP_REST_Response ? $result->get_data() : null;
		if ( $served || ! is_array( $data ) || empty( $data['__multi3d_png'] ) || ! preg_match( '#^/multi3d/v1/ai/[0-9a-f-]{36}/result$#', $request->get_route() ) ) {
			return $served;
		}
		header( 'Content-Type: image/png' );
		header( 'Content-Length: ' . filesize( $data['__multi3d_png'] ) );
		header( 'Cache-Control: private, no-store, max-age=0' );
		readfile( $data['__multi3d_png'] ); // phpcs:ignore WordPress.WP.AlternativeFunctions
		return true;
	},
	10,
	3
);

/** Session summary for the customer interface (no other customer's data, no credentials). */
function multi3d_rest_ai_usage( WP_REST_Request $request ) {
	global $wpdb;
	$owner = multi3d_bff_owner( $request );
	if ( null === $owner ) {
		return multi3d_error( 'no_session', 401 );
	}
	$table = multi3d_ai_table();
	$rows  = $wpdb->get_results( $wpdb->prepare( "SELECT status, reserved_micro, cost_micro, usage_json, result_hash FROM {$table} WHERE owner_hash = %s", $owner ), ARRAY_A ); // phpcs:ignore WordPress.DB.PreparedSQL.InterpolatedNotPrepared
	$out   = array(
		'attempts'                  => 0,
		'successful'                => 0,
		'reported_tokens'           => 0,
		'calculated_cost_micro'     => 0,
		'pending_reservation_micro' => 0,
		'unknown_usage'             => 0,
	);
	foreach ( $rows ? $rows : array() as $r ) {
		if ( 'released' === $r['status'] ) {
			continue;
		}
		++$out['attempts'];
		if ( 'completed' === $r['status'] && ! empty( $r['result_hash'] ) ) {
			++$out['successful'];
		}
		$usage = null === $r['usage_json'] ? null : json_decode( $r['usage_json'], true );
		if ( is_array( $usage ) && isset( $usage['totalTokens'] ) && is_int( $usage['totalTokens'] ) ) {
			$out['reported_tokens'] += $usage['totalTokens'];
		}
		if ( null !== $r['cost_micro'] ) {
			$out['calculated_cost_micro'] += (int) $r['cost_micro'];
		}
		if ( 'reserved' === $r['status'] || 'unresolved' === $r['status'] || ( 'completed' === $r['status'] && null === $r['cost_micro'] ) ) {
			$out['pending_reservation_micro'] += (int) $r['reserved_micro'];
		}
		if ( 'unresolved' === $r['status'] || ( 'completed' === $r['status'] && null === $r['cost_micro'] ) ) {
			++$out['unknown_usage'];
		}
	}
	return multi3d_json( $out );
}

/**
 * The receipt of an accepted AI image in a quotation: this session's completed generation of exactly
 * the quoted arrangement, whose result is exactly the image. Returns the ledger row or null.
 */
function multi3d_ai_verify_receipt( $receipt_id, $owner, $arrangement_sha256, $image_hash ) {
	$row = multi3d_ai_owned_row( $receipt_id, $owner );
	if ( ! $row || 'completed' !== $row['status'] || empty( $row['result_hash'] ) ) {
		return null;
	}
	if ( ! hash_equals( (string) $row['arrangement_sha256'], (string) $arrangement_sha256 ) || ! hash_equals( (string) $row['result_hash'], (string) $image_hash ) ) {
		return null;
	}
	return $row;
}

add_action(
	'rest_api_init',
	function () {
		$uuid = '(?P<id>[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})';
		foreach (
			array(
				array( '/ai/reserve', 'POST', 'multi3d_rest_ai_reserve' ),
				array( '/ai/' . $uuid . '/settle', 'POST', 'multi3d_rest_ai_settle' ),
				array( '/ai/' . $uuid . '/result', 'POST', 'multi3d_rest_ai_store_result' ),
				array( '/ai/' . $uuid . '/result', 'GET', 'multi3d_rest_ai_get_result' ),
				array( '/ai/' . $uuid . '/request', 'POST', 'multi3d_rest_ai_store_request' ),
				array( '/ai/' . $uuid . '/request', 'GET', 'multi3d_rest_ai_get_request' ),
				array( '/ai/usage', 'GET', 'multi3d_rest_ai_usage' ),
			) as $r
		) {
			register_rest_route(
				'multi3d/v1',
				$r[0],
				array(
					'methods'             => $r[1],
					'callback'            => $r[2],
					'permission_callback' => 'multi3d_bff_verify',
				)
			);
		}
	}
);

/** Result files are only needed to reuse an identical request; the ledger rows are kept. */
add_action(
	'multi3d_purge_quotes',
	function () {
		$dir = multi3d_ai_results_dir();
		foreach ( glob( $dir . '/*.png' ) ?: array() as $file ) {
			if ( filemtime( $file ) < time() - MULTI3D_AI_RESULT_KEEP_HOURS * HOUR_IN_SECONDS ) {
				function_exists( 'wp_delete_file' ) ? wp_delete_file( $file ) : unlink( $file ); // phpcs:ignore WordPress.WP.AlternativeFunctions
			}
		}
	}
);

// ------------------------------------------------------------------------------------------------
// Administration: WooCommerce → "AI visualizations": ledger, totals and resolution of unknown outcomes.

/** Download of the exact request of a ledger entry (scene + prompt + API parameters) for administrators. */
add_action(
	'admin_post_multi3d_ai_request',
	function () {
		if ( ! current_user_can( 'manage_woocommerce' ) || ! isset( $_GET['id'] ) || ! check_admin_referer( 'multi3d_ai_request' ) ) {
			wp_die( 'Forbidden', 403 );
		}
		global $wpdb;
		$table = multi3d_ai_table();
		$id    = sanitize_text_field( wp_unslash( $_GET['id'] ) );
		$row   = $wpdb->get_row( $wpdb->prepare( "SELECT * FROM {$table} WHERE id = %s", $id ), ARRAY_A ); // phpcs:ignore WordPress.DB.PreparedSQL.InterpolatedNotPrepared
		$doc   = $row ? multi3d_ai_request_document( $row ) : null;
		if ( ! $doc ) {
			wp_die( 'Not found', 404 );
		}
		header( 'Content-Type: application/json; charset=utf-8' );
		header( 'Content-Disposition: attachment; filename="ai-request-' . $row['id'] . '.json"' );
		header( 'Cache-Control: private, no-store, max-age=0' );
		echo wp_json_encode( $doc, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES );
		exit;
	}
);

add_action(
	'admin_menu',
	function () {
		add_submenu_page( 'woocommerce', 'AI visualizations', 'AI visualizations', 'manage_woocommerce', 'multi3d-ai-ledger', 'multi3d_ai_admin_page' );
	}
);

/** Resolves an unresolved attempt: "released" (provider confirms no charge) or "charged" (keep the reservation as cost). */
function multi3d_ai_resolve( $id, $resolution ) {
	global $wpdb;
	$table = multi3d_ai_table();
	$row   = $wpdb->get_row( $wpdb->prepare( "SELECT * FROM {$table} WHERE id = %s", $id ), ARRAY_A ); // phpcs:ignore WordPress.DB.PreparedSQL.InterpolatedNotPrepared
	if ( ! $row || 'unresolved' !== $row['status'] || ! in_array( $resolution, array( 'released', 'charged' ), true ) ) {
		return false;
	}
	$data = 'released' === $resolution
		? array( 'status' => 'released', 'resolution' => 'admin_no_charge' )
		: array( 'status' => 'completed', 'cost_micro' => (int) $row['reserved_micro'], 'cost_basis' => 'unknown', 'resolution' => 'admin_charged_reservation' );
	return false !== $wpdb->update( $table, $data, array( 'id' => $id, 'status' => 'unresolved' ) );
}

function multi3d_ai_admin_page() {
	global $wpdb;
	if ( ! current_user_can( 'manage_woocommerce' ) ) {
		return;
	}
	if ( isset( $_POST['multi3d_ai_resolve'], $_POST['id'] ) && check_admin_referer( 'multi3d_ai_resolve' ) ) {
		multi3d_ai_resolve( sanitize_text_field( wp_unslash( $_POST['id'] ) ), sanitize_key( wp_unslash( $_POST['multi3d_ai_resolve'] ) ) );
	}
	$table     = multi3d_ai_table();
	$committed = multi3d_ai_committed_sql();
	$day       = (int) $wpdb->get_var( $wpdb->prepare( "SELECT COALESCE(SUM({$committed}), 0) FROM {$table} WHERE created_at >= %s", gmdate( 'Y-m-d 00:00:00' ) ) ); // phpcs:ignore WordPress.DB.PreparedSQL.InterpolatedNotPrepared
	$month     = (int) $wpdb->get_var( $wpdb->prepare( "SELECT COALESCE(SUM({$committed}), 0) FROM {$table} WHERE created_at >= %s", gmdate( 'Y-m-01 00:00:00' ) ) ); // phpcs:ignore WordPress.DB.PreparedSQL.InterpolatedNotPrepared
	$rows      = $wpdb->get_results( "SELECT * FROM {$table} ORDER BY created_at DESC LIMIT 200", ARRAY_A ); // phpcs:ignore WordPress.DB.PreparedSQL.InterpolatedNotPrepared
	$usd       = fn( $micro ) => null === $micro ? '—' : '$' . number_format( (int) $micro / 1000000, 5 );
	echo '<div class="wrap"><h1>AI visualizations — generation ledger</h1>';
	echo '<p>Amounts are calculated from provider-reported token usage and the configured rates; they are not provider invoices. Unknown usage is counted at its reservation until resolved.</p>';
	printf( '<p>Today: %s · This month: %s · No spending or rate limits are configured.</p>', esc_html( $usd( $day ) ), esc_html( $usd( $month ) ) );
	echo '<table class="widefat striped"><thead><tr><th>Created (UTC)</th><th>Status</th><th>Model / preset</th><th>Size</th><th>Reserved</th><th>Cost</th><th>Usage</th><th>Duration</th><th>Request id</th><th>Prompt</th><th>Error</th><th>Request</th><th></th></tr></thead><tbody>';
	foreach ( $rows ? $rows : array() as $r ) {
		echo '<tr>';
		foreach ( array( $r['created_at'], $r['status'], $r['model'] . ' / ' . $r['preset'] . ' (' . $r['quality'] . ')', $r['size'] . ( $r['width'] ? ' → ' . $r['width'] . '×' . $r['height'] : '' ), $usd( $r['reserved_micro'] ), $usd( $r['cost_micro'] ) . ( $r['cost_basis'] ? ' (' . $r['cost_basis'] . ')' : '' ), (string) $r['usage_json'], null === $r['duration_ms'] ? '—' : $r['duration_ms'] . ' ms', (string) $r['request_id'], $r['prompt_version'], (string) $r['error'] . ( $r['resolution'] ? ' ' . $r['resolution'] : '' ) ) as $cell ) {
			echo '<td>' . esc_html( (string) $cell ) . '</td>';
		}
		$stored = file_exists( multi3d_ai_results_dir() . '/' . $r['id'] . '.request.json' );
		echo '<td>' . ( $stored ? '<a href="' . esc_url( wp_nonce_url( admin_url( 'admin-post.php?action=multi3d_ai_request&id=' . rawurlencode( $r['id'] ) ), 'multi3d_ai_request' ) ) . '">JSON</a>' : '—' ) . '</td>';
		echo '<td>';
		if ( 'unresolved' === $r['status'] ) {
			foreach ( array( 'released' => 'No charge', 'charged' => 'Charged (reservation)' ) as $value => $label ) {
				echo '<form method="post" style="display:inline">';
				wp_nonce_field( 'multi3d_ai_resolve' );
				printf( '<input type="hidden" name="id" value="%s"><button class="button" name="multi3d_ai_resolve" value="%s">%s</button></form> ', esc_attr( $r['id'] ), esc_attr( $value ), esc_html( $label ) );
			}
		}
		echo '</td></tr>';
	}
	echo '</tbody></table></div>';
}
