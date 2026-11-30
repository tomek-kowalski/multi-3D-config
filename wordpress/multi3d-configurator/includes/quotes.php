<?php
/**
 * Quotations ("Oferta") for the multi-furniture configurator. BFF-only endpoints
 * (includes/bff.php): every call is signed by the configurator's server and carries the customer's
 * anonymous session; a quotation is reachable only by the session that created it.
 *
 * - POST /multi3d/v1/quotes                     reserve: {arrangement_sha256, share{token_hash, snapshot,
 *                                               schema_version}} → {id, number, created_at, expires_at}.
 *                                               Creates the quotation row (UUID v4 id, unique number) and the
 *                                               immutable configuration snapshot whose link the PDF prints,
 *                                               in one transaction.
 * - GET  /multi3d/v1/quotes                     the calling session's quotations.
 * - PUT  /multi3d/v1/quotes/<id>                {number, quote, renderings, arrangement_sha256, text?,
 *                                               configuration_url?}: the quotation JSON (configuration + pricing
 *                                               snapshot), the gallery image references (`renderings`: metadata
 *                                               of each quotation gallery image in gallery order — engine
 *                                               rendering or AI enhancement, gallery id, AI options), readable
 *                                               summary and verified configuration link as post meta of the
 *                                               "multi3d_quote" record. Once.
 * - POST /multi3d/v1/quotes/<id>/pdf            the PDF (raw body), written once, outside the database.
 * - GET  /multi3d/v1/quotes/<id>/pdf            the stored PDF (only once registered as an inquiry, 409 before).
 * - POST /multi3d/v1/quotes/<id>/renderings/<n> gallery image n (raw PNG body, n = 1..6), written once.
 * - POST /multi3d/v1/quotes/<id>/inquiry        {delivery: "pdf"}: registers the quotation as an inquiry before the
 *                                               browser saves the PDF (500 inquiry_failed: do not deliver).
 * - POST /multi3d/v1/quotes/<id>/email          {email}: CONCEPT — registers the quotation as an inquiry with
 *                                               delivery "email" and that address (rate-limited); no message is
 *                                               sent (wp_mail is never called).
 *
 * Inquiries: every quotation handed to a customer is one private record of the "Zapytania z konfiguratora"
 * post type (multi3d_enquiry, includes/enquiries.php), found by the quotation id. A download followed by an
 * e-mail updates that record (delivery "both"). It keeps its own copy of the quotation document, so it
 * outlives the 60-day quotation; the PDF and rendering files it references expire with the quotation.
 * - POST /multi3d/v1/quotes/<id>/cart-claim     single-use claim (1 h) linking the cart hand-off to the quotation.
 *
 * The quotation number (OF-YYYYMMDD-XXXXXX) is for people only: it is never accepted as an identifier or
 * as proof of anything. Files live in uploads/multi3d-quotes/<id>/ behind "Require all denied".
 *
 * Retention: temporary quotations (and their configuration link) expire after 60 days (daily WP-Cron);
 * a quotation whose cart was ordered is marked "ordered" and kept, and the order gets its own copy.
 *
 * Legacy quotations (stored before the BFF, CPT records named by number without a table row) have no
 * owner: no session can reach them through the API, their former public endpoints no longer exist, and
 * they are still removed by the purge after their 60 days.
 *
 * @package multi3d
 */

defined( 'ABSPATH' ) || exit;

const MULTI3D_QUOTE_POST_TYPE          = 'multi3d_quote';
const MULTI3D_QUOTE_RETENTION_DAYS     = 60;
const MULTI3D_QUOTE_MAX_PDF_BYTES      = 8388608;
const MULTI3D_QUOTE_MAX_RENDER_BYTES   = 12582912; // PHP post_max_size must allow this (1920x1080 PNG: ~2-6 MB).
const MULTI3D_QUOTE_MAX_IMAGES         = 6;  // Quotation gallery images (configurator MAX_GALLERY_IMAGES).
const MULTI3D_QUOTE_MAX_META_BYTES     = 65536;
const MULTI3D_QUOTE_MAX_JSON_BYTES     = 262144;
const MULTI3D_EMAILS_PER_HOUR          = 5;  // E-mail deliveries (concept: registrations) per IP.
const MULTI3D_EMAILS_PER_DAY_SESSION   = 10;
const MULTI3D_QUOTES_PER_HOUR_IP       = 20;
const MULTI3D_QUOTES_PER_HOUR_SESSION  = 10;
const MULTI3D_QUOTE_NUMBER_ATTEMPTS    = 8;
const MULTI3D_QUOTE_RESERVATION_HOURS  = 24;
const MULTI3D_CART_CLAIM_SECONDS       = 3600;
/** Legacy numbers (4 characters) and current ones (6 characters). */
const MULTI3D_QUOTE_NUMBER_RE          = '/^OF-\d{8}-[A-Z0-9]{4,6}$/';
const MULTI3D_QUOTE_LEGACY_NUMBER_RE   = '/^OF-\d{8}-[A-Z0-9]{4}$/';

add_action(
	'init',
	function () {
		register_post_type(
			MULTI3D_QUOTE_POST_TYPE,
			array(
				// Technical storage of every saved quotation (document, rendering metadata); the readable
				// records for staff are in "Zapytania z konfiguratora" (includes/enquiries.php).
				'label'           => __( 'Technical enquiry monitoring', 'multi3d' ),
				'public'          => false,
				'show_ui'         => true,
				'show_in_menu'    => 'woocommerce',
				'supports'        => array( 'title' ),
				'capability_type' => 'shop_order',
				'map_meta_cap'    => true,
			)
		);
	}
);

function multi3d_schedule_quote_purge() {
	if ( ! wp_next_scheduled( 'multi3d_purge_quotes' ) ) {
		wp_schedule_event( time() + HOUR_IN_SECONDS, 'daily', 'multi3d_purge_quotes' );
	}
}

function multi3d_unschedule_quote_purge() {
	wp_clear_scheduled_hook( 'multi3d_purge_quotes' );
}

function multi3d_quotes_root() {
	$uploads = wp_upload_dir();
	return trailingslashit( $uploads['basedir'] ) . 'multi3d-quotes';
}

/** File directory of a quotation: by internal id (current) or by number (legacy). */
function multi3d_quote_dir( $key ) {
	return multi3d_quotes_root() . '/' . $key;
}

function multi3d_ensure_quote_dir( $id ) {
	$dir = multi3d_quote_dir( $id );
	if ( ! wp_mkdir_p( $dir ) ) {
		return null;
	}
	// The files are only e-mailed, served to their owner through the BFF, or opened by staff.
	$root = multi3d_quotes_root();
	if ( ! file_exists( $root . '/.htaccess' ) ) {
		file_put_contents( $root . '/.htaccess', "Require all denied\nDeny from all\n" ); // phpcs:ignore WordPress.WP.AlternativeFunctions
		file_put_contents( $root . '/index.php', "<?php // Silence.\n" ); // phpcs:ignore WordPress.WP.AlternativeFunctions
	}
	return $dir;
}

/** "OF-20261124-7K3QZD": date plus 6 characters from a CSPRNG (30 bits; uniqueness is enforced by the database). */
function multi3d_generate_quote_number() {
	$alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
	$suffix   = '';
	for ( $i = 0; $i < 6; $i++ ) {
		$suffix .= $alphabet[ random_int( 0, strlen( $alphabet ) - 1 ) ];
	}
	return 'OF-' . gmdate( 'Ymd' ) . '-' . $suffix;
}

/** The quotation row with this id owned by `$owner`, or null (unknown and foreign quotations look the same). */
function multi3d_owned_quote( $id, $owner ) {
	global $wpdb;
	if ( null === $owner || ! preg_match( MULTI3D_UUID_RE, (string) $id ) ) {
		return null;
	}
	$table = multi3d_table( 'quotes' );
	$row   = $wpdb->get_row( $wpdb->prepare( "SELECT * FROM {$table} WHERE id = %s", $id ), ARRAY_A ); // phpcs:ignore WordPress.DB.PreparedSQL.InterpolatedNotPrepared
	if ( ! $row || ! hash_equals( (string) $row['owner_hash'], $owner ) ) {
		return null;
	}
	if ( 'ordered' !== $row['status'] && ! empty( $row['expires_at'] ) && $row['expires_at'] < multi3d_now_utc() ) {
		return null;
	}
	return $row;
}

function multi3d_is_duplicate_key_error( $error ) {
	return is_string( $error ) && false !== stripos( $error, 'Duplicate' );
}

/**
 * Reserves a quotation: a row with a fresh UUID and a unique number, plus its configuration snapshot,
 * in one transaction. A number collision (unique index) is retried with a new number inside the same
 * transaction (MySQL rolls back the failed statement only). Returns the row or a WP_REST_Response.
 */
function multi3d_reserve_quote( $owner, $arrangement_sha256, array $share ) {
	global $wpdb;
	$quotes = multi3d_table( 'quotes' );
	$wpdb->query( 'START TRANSACTION' );
	$suppress = $wpdb->suppress_errors( true );
	$row      = null;
	for ( $attempt = 0; $attempt < MULTI3D_QUOTE_NUMBER_ATTEMPTS; $attempt++ ) {
		$candidate = array(
			'id'                 => multi3d_uuid4(),
			'number'             => apply_filters( 'multi3d_quote_number', multi3d_generate_quote_number(), $attempt ),
			'owner_hash'         => $owner,
			'arrangement_sha256' => $arrangement_sha256,
			'status'             => 'reserved',
			'has_pdf'            => 0,
			'created_at'         => multi3d_now_utc(),
			// A reservation that never receives its quotation document is removed after a day.
			'expires_at'         => gmdate( 'Y-m-d H:i:s', time() + MULTI3D_QUOTE_RESERVATION_HOURS * HOUR_IN_SECONDS ),
		);
		if ( false !== $wpdb->insert( $quotes, $candidate ) ) {
			$row = $candidate;
			break;
		}
		if ( ! multi3d_is_duplicate_key_error( $wpdb->last_error ) ) {
			break;
		}
		do_action( 'multi3d_quote_number_collision', $candidate['number'] );
	}
	$shared = $row ? multi3d_insert_share( $share['token_hash'], $share['snapshot'], $share['schema_version'], $owner, $row['id'] ) : null;
	if ( $row && $shared ) {
		$wpdb->update( $quotes, array( 'share_id' => $shared['id'] ), array( 'id' => $row['id'] ) );
		$row['share_id'] = $shared['id'];
		$wpdb->query( 'COMMIT' );
	} else {
		$wpdb->query( 'ROLLBACK' );
		$row = null;
	}
	$wpdb->suppress_errors( $suppress );
	return $row;
}

function multi3d_rest_reserve_quote( WP_REST_Request $request ) {
	$owner = multi3d_bff_owner( $request );
	if ( null === $owner ) {
		return multi3d_error( 'no_session', 401 );
	}
	$body  = $request->get_json_params();
	$body  = is_array( $body ) ? $body : array();
	$share = is_array( $body['share'] ?? null ) ? $body['share'] : array();
	$hash  = (string) ( $body['arrangement_sha256'] ?? '' );
	if ( ! preg_match( MULTI3D_HASH_RE, $hash ) || ! preg_match( MULTI3D_HASH_RE, (string) ( $share['token_hash'] ?? '' ) )
		|| ! multi3d_valid_snapshot( $share['snapshot'] ?? null ) || (int) ( $share['schema_version'] ?? 0 ) < 1 ) {
		return multi3d_error( 'snapshot_invalid', 422 );
	}
	if ( multi3d_rate_limit_request( $request, 'quote', MULTI3D_QUOTES_PER_HOUR_IP, MULTI3D_QUOTES_PER_HOUR_SESSION, HOUR_IN_SECONDS ) ) {
		return multi3d_error( 'rate_limited', 429 );
	}
	$row = multi3d_reserve_quote(
		$owner,
		$hash,
		array(
			'token_hash'     => $share['token_hash'],
			'snapshot'       => $share['snapshot'],
			'schema_version' => (int) $share['schema_version'],
		)
	);
	if ( ! $row ) {
		return multi3d_error( 'storage_failed', 500 );
	}
	return multi3d_json(
		array(
			'id'         => $row['id'],
			'number'     => $row['number'],
			'created_at' => multi3d_iso( $row['created_at'] ),
			'expires_at' => multi3d_iso( multi3d_utc_plus_days( MULTI3D_QUOTE_RETENTION_DAYS, $row['created_at'] ) ),
		),
		201
	);
}

function multi3d_rest_list_quotes( WP_REST_Request $request ) {
	global $wpdb;
	$owner = multi3d_bff_owner( $request );
	if ( null === $owner ) {
		return multi3d_json( array( 'quotes' => array() ) );
	}
	$table = multi3d_table( 'quotes' );
	$rows  = $wpdb->get_results(
		$wpdb->prepare(
			"SELECT id, number, status, has_pdf, created_at, expires_at FROM {$table} WHERE owner_hash = %s AND status <> 'reserved' AND (status = 'ordered' OR expires_at IS NULL OR expires_at >= %s) ORDER BY created_at DESC LIMIT 50", // phpcs:ignore WordPress.DB.PreparedSQL.InterpolatedNotPrepared
			$owner,
			multi3d_now_utc()
		),
		ARRAY_A
	);
	$quotes = array();
	foreach ( $rows ? $rows : array() as $row ) {
		$quotes[] = array(
			'id'         => $row['id'],
			'number'     => $row['number'],
			'status'     => $row['status'],
			// The stored PDF is offered again only for quotations registered as an inquiry.
			'has_pdf'    => (bool) (int) $row['has_pdf'] && multi3d_find_quote_inquiry( $row['id'] ) > 0,
			'created_at' => multi3d_iso( $row['created_at'] ),
			'expires_at' => multi3d_iso( $row['expires_at'] ),
		);
	}
	return multi3d_json( array( 'quotes' => $quotes ) );
}

function multi3d_rest_store_quote( WP_REST_Request $request ) {
	global $wpdb;
	$row = multi3d_owned_quote( $request['id'], multi3d_bff_owner( $request ) );
	if ( ! $row ) {
		return multi3d_error( 'quote_not_found', 404 );
	}
	if ( 'reserved' !== $row['status'] ) {
		return multi3d_error( 'quote_already_stored', 409 );
	}
	$body       = $request->get_json_params();
	$body       = is_array( $body ) ? $body : array();
	$quote_json = (string) ( $body['quote'] ?? '' );
	$renderings = (string) ( $body['renderings'] ?? '' );
	$quote      = strlen( $quote_json ) <= MULTI3D_QUOTE_MAX_JSON_BYTES ? json_decode( $quote_json, true ) : null;
	if ( ! is_array( $quote ) || 'multi3d-quote' !== ( $quote['format'] ?? '' ) || ( $quote['number'] ?? '' ) !== $row['number'] || ( $body['number'] ?? '' ) !== $row['number'] ) {
		return multi3d_error( 'invalid_quote', 422 );
	}
	// Exactly the configuration the quotation was reserved with (and whose link the PDF prints).
	if ( ! hash_equals( (string) $row['arrangement_sha256'], (string) ( $body['arrangement_sha256'] ?? '' ) ) ) {
		return multi3d_error( 'snapshot_mismatch', 422 );
	}
	$images = strlen( $renderings ) <= MULTI3D_QUOTE_MAX_META_BYTES ? json_decode( $renderings, true ) : null;
	// 0 to MAX images: a quotation without visualizations is valid.
	if ( ! is_array( $images ) || count( $images ) > MULTI3D_QUOTE_MAX_IMAGES ) {
		return multi3d_error( 'invalid_renderings', 422 );
	}
	// Only AI photographs, each accepted, with a receipt of this session's completed generation of exactly
	// this quotation's arrangement, whose result is exactly the image declared here. A local rendering
	// (e.g. the comparison reference) is never a quotation image.
	foreach ( $images as $image ) {
		if ( ! is_array( $image ) || 'ai' !== ( $image['source'] ?? 'rendering' ) ) {
			return multi3d_error( 'invalid_renderings', 422 );
		}
		$enhancement = is_array( $image['enhancement'] ?? null ) ? $image['enhancement'] : array();
		if ( 'accepted' !== ( $image['review'] ?? '' )
			|| ! multi3d_ai_verify_receipt( (string) ( $enhancement['receiptId'] ?? '' ), $row['owner_hash'], $row['arrangement_sha256'], (string) ( $enhancement['imageHash'] ?? '' ) ) ) {
			return multi3d_error( 'invalid_receipt', 422 );
		}
	}
	// Readable summary for the inquiry record (written by the configurator's server from this document).
	$text = is_string( $body['text'] ?? null ) ? wp_check_invalid_utf8( $body['text'] ) : '';
	if ( strlen( $text ) > MULTI3D_ENQUIRY_MAX_TEXT ) {
		return multi3d_error( 'invalid_quote', 422 );
	}
	// The configuration link printed in the PDF: kept only when its token is the one of this quotation's snapshot.
	$link    = multi3d_verified_quote_link( $row, (string) ( $body['configuration_url'] ?? '' ) );
	$post_id = wp_insert_post(
		array(
			'post_type'   => MULTI3D_QUOTE_POST_TYPE,
			'post_status' => 'private',
			'post_title'  => $row['number'],
		),
		true
	);
	if ( is_wp_error( $post_id ) ) {
		return multi3d_error( 'storage_failed', 500 );
	}
	update_post_meta( $post_id, '_multi3d_quote_id', $row['id'] );
	update_post_meta( $post_id, '_multi3d_quote', wp_slash( wp_json_encode( $quote ) ) );
	update_post_meta( $post_id, '_multi3d_renderings', wp_slash( wp_json_encode( array_values( $images ) ) ) );
	update_post_meta( $post_id, '_multi3d_quote_text', wp_slash( $text ) );
	update_post_meta( $post_id, '_multi3d_configuration_url', $link );
	$updated = $wpdb->update(
		multi3d_table( 'quotes' ),
		array(
			'post_id'    => $post_id,
			'status'     => 'stored',
			'expires_at' => multi3d_utc_plus_days( MULTI3D_QUOTE_RETENTION_DAYS, $row['created_at'] ),
		),
		array(
			'id'     => $row['id'],
			'status' => 'reserved',
		)
	);
	if ( 1 !== $updated ) {
		wp_delete_post( $post_id, true ); // A concurrent store won.
		return multi3d_error( 'quote_already_stored', 409 );
	}
	return multi3d_json( array( 'stored' => true ), 201 );
}

function multi3d_rest_store_pdf( WP_REST_Request $request ) {
	global $wpdb;
	$row = multi3d_owned_quote( $request['id'], multi3d_bff_owner( $request ) );
	if ( ! $row || 'reserved' === $row['status'] ) {
		return multi3d_error( 'quote_not_found', 404 );
	}
	if ( (int) $row['has_pdf'] ) {
		return multi3d_json( array( 'stored' => true ) ); // Written once; never replaced.
	}
	$bytes = (string) $request->get_body();
	if ( strlen( $bytes ) > MULTI3D_QUOTE_MAX_PDF_BYTES || 0 !== strpos( $bytes, '%PDF-' ) ) {
		return multi3d_error( 'invalid_pdf', 422 );
	}
	$dir = multi3d_ensure_quote_dir( $row['id'] );
	if ( ! $dir || false === file_put_contents( $dir . '/quote.pdf', $bytes ) ) { // phpcs:ignore WordPress.WP.AlternativeFunctions
		return multi3d_error( 'storage_failed', 500 );
	}
	$wpdb->update( multi3d_table( 'quotes' ), array( 'has_pdf' => 1 ), array( 'id' => $row['id'] ) );
	return multi3d_json( array( 'stored' => true ), 201 );
}

function multi3d_rest_get_pdf( WP_REST_Request $request ) {
	$row  = multi3d_owned_quote( $request['id'], multi3d_bff_owner( $request ) );
	$file = $row ? multi3d_quote_dir( $row['id'] ) . '/quote.pdf' : '';
	if ( ! $row || ! (int) $row['has_pdf'] || ! file_exists( $file ) ) {
		return multi3d_error( 'quote_not_found', 404 );
	}
	// Never handed out unless it is registered as an inquiry.
	if ( ! multi3d_find_quote_inquiry( $row['id'] ) ) {
		return multi3d_error( 'quote_not_registered', 409 );
	}
	return new WP_REST_Response( array( '__multi3d_pdf' => $file, 'number' => $row['number'] ), 200 );
}

/** Serves the PDF of multi3d_rest_get_pdf as raw bytes instead of JSON. */
add_filter(
	'rest_pre_serve_request',
	function ( $served, $result, $request ) {
		$data = $result instanceof WP_REST_Response ? $result->get_data() : null;
		if ( $served || ! is_array( $data ) || empty( $data['__multi3d_pdf'] ) || ! preg_match( '#^/multi3d/v1/quotes/[0-9a-f-]{36}/pdf$#', $request->get_route() ) ) {
			return $served;
		}
		header( 'Content-Type: application/pdf' );
		header( 'Content-Length: ' . filesize( $data['__multi3d_pdf'] ) );
		header( 'Cache-Control: private, no-store, max-age=0' );
		header( 'X-Multi3D-Quote-Number: ' . $data['number'] );
		readfile( $data['__multi3d_pdf'] ); // phpcs:ignore WordPress.WP.AlternativeFunctions
		return true;
	},
	10,
	3
);

function multi3d_rest_store_rendering( WP_REST_Request $request ) {
	$row   = multi3d_owned_quote( $request['id'], multi3d_bff_owner( $request ) );
	$index = (int) $request['index'];
	if ( ! $row || 'reserved' === $row['status'] ) {
		return multi3d_error( 'quote_not_found', 404 );
	}
	$renderings = json_decode( (string) get_post_meta( (int) $row['post_id'], '_multi3d_renderings', true ), true );
	if ( $index < 1 || $index > ( is_array( $renderings ) ? count( $renderings ) : 0 ) ) {
		return multi3d_error( 'invalid_index', 422 );
	}
	$dir  = multi3d_ensure_quote_dir( $row['id'] );
	$file = $dir . '/render-' . $index . '.png';
	if ( file_exists( $file ) ) {
		return multi3d_json( array( 'stored' => true ) ); // Written once; never replaced.
	}
	$bytes = (string) $request->get_body();
	if ( strlen( $bytes ) > MULTI3D_QUOTE_MAX_RENDER_BYTES || 0 !== strpos( $bytes, "\x89PNG\r\n\x1a\n" ) ) {
		return multi3d_error( 'invalid_image', 422 );
	}
	// An AI image must be exactly the generation result its receipt names (verified when the quotation was stored).
	$image = $renderings[ $index - 1 ];
	if ( is_array( $image ) && 'ai' === ( $image['source'] ?? 'rendering' ) && ! hash_equals( (string) ( $image['enhancement']['imageHash'] ?? '' ), hash( 'sha256', $bytes ) ) ) {
		return multi3d_error( 'image_mismatch', 422 );
	}
	if ( ! $dir || false === file_put_contents( $file, $bytes ) ) { // phpcs:ignore WordPress.WP.AlternativeFunctions
		return multi3d_error( 'storage_failed', 500 );
	}
	return multi3d_json( array( 'stored' => true ), 201 );
}

/**
 * E-mail delivery is a CONCEPT in this version: the quotation is registered as an inquiry with delivery
 * "email" and the address the customer entered, but no message is sent (wp_mail is never called).
 */
function multi3d_rest_email_quote( WP_REST_Request $request ) {
	$owner  = multi3d_bff_owner( $request );
	$row    = multi3d_owned_quote( $request['id'], $owner );
	$params = $request->get_json_params();
	$email  = sanitize_email( (string) ( is_array( $params ) ? ( $params['email'] ?? '' ) : '' ) );
	if ( ! is_email( $email ) ) {
		return multi3d_error( 'invalid_email', 422 );
	}
	if ( ! $row || ! (int) $row['has_pdf'] || ! file_exists( multi3d_quote_dir( $row['id'] ) . '/quote.pdf' ) ) {
		return multi3d_error( 'quote_not_found', 404 );
	}
	if ( multi3d_rate_limited( 'mail_ip', multi3d_bff_client_ip( $request ), MULTI3D_EMAILS_PER_HOUR, HOUR_IN_SECONDS )
		|| multi3d_rate_limited( 'mail_s', $owner, MULTI3D_EMAILS_PER_DAY_SESSION, DAY_IN_SECONDS ) ) {
		return multi3d_error( 'rate_limited', 429 );
	}
	$inquiry = multi3d_register_quote_inquiry( $row, 'email', array( 'email' => $email ) );
	if ( is_wp_error( $inquiry ) ) {
		return multi3d_error( 'inquiry_failed', 500 );
	}
	return multi3d_json(
		array(
			'registered' => true,
			'sent'       => false,
			'concept'    => true,
			'delivery'   => $inquiry['delivery'],
		)
	);
}

/** POST /quotes/<id>/inquiry {delivery: "pdf"}: registers the quotation before the browser saves its PDF. */
function multi3d_rest_quote_inquiry( WP_REST_Request $request ) {
	$row    = multi3d_owned_quote( $request['id'], multi3d_bff_owner( $request ) );
	$params = $request->get_json_params();
	if ( 'pdf' !== ( is_array( $params ) ? ( $params['delivery'] ?? '' ) : '' ) ) {
		return multi3d_error( 'invalid_request', 400 );
	}
	if ( ! $row || ! (int) $row['has_pdf'] || ! file_exists( multi3d_quote_dir( $row['id'] ) . '/quote.pdf' ) ) {
		return multi3d_error( 'quote_not_found', 404 );
	}
	$inquiry = multi3d_register_quote_inquiry( $row, 'pdf' );
	if ( is_wp_error( $inquiry ) ) {
		return multi3d_error( 'inquiry_failed', 500 );
	}
	return multi3d_json(
		array(
			'registered' => true,
			'created'    => $inquiry['created'],
			'delivery'   => $inquiry['delivery'],
		),
		$inquiry['created'] ? 201 : 200
	);
}

// ------------------------------------------------------------------------------------------------
// Quotation inquiries: every quotation handed to a customer (PDF download, e-mail, or both) is a
// record of the "Zapytania z konfiguratora" post type (includes/enquiries.php), one per quotation.

const MULTI3D_QUOTE_INQUIRY_KEY        = '_multi3d_quote_inquiry';
const MULTI3D_QUOTE_INQUIRY_MAX_EVENTS = 50;

/** The configuration link if it is exactly the link of this quotation's snapshot, else ''. */
function multi3d_verified_quote_link( array $row, $link ) {
	global $wpdb;
	if ( empty( $row['share_id'] ) || ! preg_match( '#^https?://[^\s/?\#]+(?:/[^\s?\#]*)?/c/([A-Za-z0-9_-]{43})$#', $link, $m ) ) {
		return '';
	}
	$table = multi3d_table( 'shared_configs' );
	$hash  = $wpdb->get_var( $wpdb->prepare( "SELECT token_hash FROM {$table} WHERE id = %s", $row['share_id'] ) ); // phpcs:ignore WordPress.DB.PreparedSQL.InterpolatedNotPrepared
	return is_string( $hash ) && hash_equals( $hash, hash( 'sha256', $m[1] ) ) ? $link : '';
}

/**
 * The quotation's gallery images in gallery order, as stored with it: file name, gallery id, source
 * ("rendering" or "ai"), size, AI provider and options. Values are sanitized for the readable record.
 */
function multi3d_quote_gallery_references( $quote_id, $quote_post ) {
	$images = json_decode( (string) get_post_meta( $quote_post, '_multi3d_renderings', true ), true );
	$out    = array();
	foreach ( is_array( $images ) ? array_values( $images ) : array() as $i => $image ) {
		$image = is_array( $image ) ? $image : array();
		$ai    = 'ai' === ( $image['source'] ?? '' ) && is_array( $image['enhancement'] ?? null );
		$size  = $ai ? $image['enhancement'] : $image;
		$opts  = array();
		if ( $ai && is_array( $image['enhancement']['options'] ?? null ) ) {
			foreach ( $image['enhancement']['options'] as $key => $value ) {
				if ( is_string( $value ) && '' !== $value ) {
					$opts[] = sanitize_key( (string) $key ) . ': ' . sanitize_text_field( $value );
				}
			}
		}
		$out[] = array(
			'index'      => $i + 1,
			'file'       => 'render-' . ( $i + 1 ) . '.png',
			'gallery_id' => preg_match( '/^[A-Za-z0-9-]{1,64}$/', (string) ( $image['galleryId'] ?? '' ) ) ? (string) $image['galleryId'] : '',
			'source'     => $ai ? 'ai' : 'rendering',
			'view'       => sanitize_key( (string) ( $image['view'] ?? '' ) ),
			'width'      => (int) ( $size['width'] ?? 0 ),
			'height'     => (int) ( $size['height'] ?? 0 ),
			'provider'   => $ai ? sanitize_text_field( (string) ( $image['enhancement']['provider'] ?? '' ) ) : '',
			'options'    => implode( '; ', $opts ),
		);
	}
	return $out;
}

/** The inquiry record of a quotation (by its internal id), or 0. */
function multi3d_find_quote_inquiry( $quote_id ) {
	$ids = get_posts(
		array(
			'post_type'      => MULTI3D_ENQUIRY_POST_TYPE,
			'post_status'    => 'any',
			'posts_per_page' => 1,
			'orderby'        => 'ID',
			'order'          => 'ASC',
			'fields'         => 'ids',
			'meta_key'       => MULTI3D_QUOTE_INQUIRY_KEY, // phpcs:ignore WordPress.DB.SlowDBQuery.slow_db_query_meta_key
			'meta_value'     => $quote_id, // phpcs:ignore WordPress.DB.SlowDBQuery.slow_db_query_meta_value
		)
	);
	return $ids ? (int) $ids[0] : 0;
}

/**
 * A short mutual-exclusion lock (unique option name: the insert of a second holder fails). Download and
 * e-mail of the same quotation at the same moment must not create two records. Stale locks expire.
 */
function multi3d_acquire_lock( $name, $seconds = 15 ) {
	global $wpdb;
	$table = $wpdb->prefix . 'options';
	$key   = 'multi3d_lock_' . $name;
	$until = time() + $seconds;
	for ( $attempt = 0; $attempt < 50; $attempt++ ) {
		$suppress = $wpdb->suppress_errors( true );
		$inserted = $wpdb->insert( $table, array( 'option_name' => $key, 'option_value' => (string) $until ) );
		$wpdb->suppress_errors( $suppress );
		if ( false !== $inserted ) {
			return $key;
		}
		$held = (int) $wpdb->get_var( $wpdb->prepare( "SELECT option_value FROM {$table} WHERE option_name = %s", $key ) ); // phpcs:ignore WordPress.DB.PreparedSQL.InterpolatedNotPrepared
		if ( $held && $held < time() ) {
			$wpdb->delete( $table, array( 'option_name' => $key, 'option_value' => (string) $held ) );
			continue;
		}
		usleep( 100000 );
	}
	return null;
}

function multi3d_release_lock( $key ) {
	global $wpdb;
	$wpdb->delete( $wpdb->prefix . 'options', array( 'option_name' => $key ) );
}

/** 'pdf', 'email', 'both' or 'none', from the deliveries that did not fail. */
function multi3d_quote_delivery_method( array $events ) {
	$methods = array();
	foreach ( $events as $event ) {
		if ( 'failed' !== ( $event['status'] ?? '' ) ) {
			$methods[ $event['method'] ] = true;
		}
	}
	if ( isset( $methods['pdf'], $methods['email'] ) ) {
		return 'both';
	}
	return $methods ? (string) array_key_first( $methods ) : 'none';
}

/** The readable record: deliveries and customer first, then the quotation summary. */
function multi3d_quote_inquiry_content( array $row, $quote_post, array $events, array $contact ) {
	$labels = array(
		'pdf'   => 'PDF (pobranie)',
		'email' => 'e-mail',
		'both'  => 'PDF (pobranie) i e-mail',
		'none'  => 'brak (wysyłka się nie powiodła)',
	);
	$status = array(
		'requested' => 'przekazano',
		'concept'   => 'zarejestrowano – wiadomość NIE została wysłana (wysyłka e-mail to koncepcja)',
	);
	$out = array(
		'Oferta z konfiguratora mebli przekazana klientowi.',
		'',
		"Numer oferty: {$row['number']}",
		'Sposób przekazania: ' . $labels[ multi3d_quote_delivery_method( $events ) ],
		'',
		'HISTORIA PRZEKAZANIA',
	);
	foreach ( $events as $event ) {
		$out[] = sprintf(
			'- %s UTC – %s%s – %s',
			gmdate( 'Y-m-d H:i', strtotime( $event['at'] ) ),
			'pdf' === $event['method'] ? 'pobranie PDF' : 'e-mail',
			empty( $event['email'] ) ? '' : ' do ' . $event['email'],
			$status[ $event['status'] ] ?? $event['status']
		);
	}
	$out[] = '';
	$out[] = 'KLIENT';
	$out[] = 'E-mail: ' . ( empty( $contact['emails'] ) ? '— (oferta pobrana jako PDF, bez danych kontaktowych)' : implode( ', ', $contact['emails'] ) );
	$out[] = '';
	$out[] = 'REFERENCJE';
	$out[] = "Oferta (id): {$row['id']}";
	$link  = (string) get_post_meta( $quote_post, '_multi3d_configuration_url', true );
	$out[] = 'Konfiguracja (link): ' . ( '' !== $link ? $link : '—' );
	$out[] = "PDF: uploads/multi3d-quotes/{$row['id']}/quote.pdf";
	$gallery = multi3d_quote_gallery_references( $row['id'], $quote_post );
	if ( ! $gallery ) {
		$out[] = 'Wizualizacje: brak (oferta bez wizualizacji)';
	}
	foreach ( $gallery as $image ) {
		$size  = $image['width'] ? sprintf( ' (%d×%d)', $image['width'], $image['height'] ) : '';
		$out[] = sprintf(
			'Wizualizacja %d (%s): uploads/multi3d-quotes/%s/%s%s',
			$image['index'],
			'ai' === $image['source'] ? 'wygenerowana przez AI – ' . $image['provider'] : 'rendering z konfiguratora',
			$row['id'],
			$image['file'],
			$size
		);
		if ( 'ai' === $image['source'] && $image['options'] ) {
			$out[] = '   Opcje AI: ' . $image['options'];
		}
	}
	$out[] = '';
	$text = (string) get_post_meta( $quote_post, '_multi3d_quote_text', true );
	if ( '' === $text ) {
		// Quotations stored before the summary existed: products, quantities and prices from the document.
		$quote = json_decode( (string) get_post_meta( $quote_post, '_multi3d_quote', true ), true );
		$lines = array();
		foreach ( (array) ( $quote['modules'] ?? array() ) as $index => $module ) {
			$lines[] = sprintf( 'MEBEL %d: %s (moduł %s)', $index + 1, (string) ( $module['typeId'] ?? '' ), (string) ( $module['moduleId'] ?? '' ) );
			foreach ( (array) ( $module['lines'] ?? array() ) as $line ) {
				$lines[] = sprintf( '   - %d × %s: %s', (int) ( $line['quantity'] ?? 0 ), (string) ( $line['reference'] ?? '' ), isset( $line['unitPrice'] ) ? number_format( (float) $line['unitPrice'], 2, ',', ' ' ) : 'brak ceny' );
			}
		}
		$lines[] = 'SUMA: ' . ( isset( $quote['total'] ) ? number_format( (float) $quote['total'], 2, ',', ' ' ) . ' ' . (string) ( $quote['currency'] ?? '' ) : 'niepełna' );
		$text    = implode( "\n", $lines );
	}
	$out[] = $text;
	return implode( "\n", $out );
}

/**
 * Creates the quotation's inquiry record, or updates it when the quotation was already handed over
 * (downloaded, then e-mailed: one record, delivery "both"). Stores the complete quotation document
 * (configuration, products, quantities, prices, total), the reference number, the configuration link,
 * the rendering and PDF references, the customer's e-mail addresses and every delivery.
 *
 * $method: 'pdf' or 'email'. Returns array( post_id, event, created, delivery ) or WP_Error; nothing
 * is delivered by the callers on an error.
 */
function multi3d_register_quote_inquiry( array $row, $method, array $details = array() ) {
	if ( 'reserved' === $row['status'] || empty( $row['post_id'] ) ) {
		return new WP_Error( 'not_stored' );
	}
	$quote_post = (int) $row['post_id'];
	$quote_json = (string) get_post_meta( $quote_post, '_multi3d_quote', true );
	if ( '' === $quote_json ) {
		return new WP_Error( 'not_stored' );
	}
	$lock = multi3d_acquire_lock( 'quote_' . $row['id'] );
	if ( null === $lock ) {
		return new WP_Error( 'locked' );
	}
	try {
		$post_id = multi3d_find_quote_inquiry( $row['id'] );
		$created = ! $post_id;
		$events  = $created ? array() : json_decode( (string) get_post_meta( $post_id, '_multi3d_deliveries', true ), true );
		$events  = is_array( $events ) ? $events : array();
		$contact = $created ? array() : json_decode( (string) get_post_meta( $post_id, '_multi3d_contact', true ), true );
		$contact = is_array( $contact ) ? $contact : array();
		$emails  = array_values( array_filter( (array) ( $contact['emails'] ?? array() ), 'is_email' ) );
		$email   = isset( $details['email'] ) ? sanitize_email( (string) $details['email'] ) : '';
		if ( 'email' === $method && is_email( $email ) && ! in_array( $email, $emails, true ) ) {
			$emails[] = $email;
		}
		$contact = array(
			'email'  => $emails ? $emails[ count( $emails ) - 1 ] : '',
			'emails' => $emails,
		);
		$event   = array(
			'id'     => multi3d_uuid4(),
			'method' => $method,
			'at'     => gmdate( 'c' ),
			'status' => 'email' === $method ? 'concept' : 'requested',
		);
		if ( 'email' === $method ) {
			$event['email'] = $email;
		}
		$events[] = $event;
		$events   = array_slice( $events, -MULTI3D_QUOTE_INQUIRY_MAX_EVENTS );
		$delivery = multi3d_quote_delivery_method( $events );

		$post = array(
			'post_type'    => MULTI3D_ENQUIRY_POST_TYPE,
			'post_status'  => 'private',
			'post_title'   => wp_slash( sprintf( '%s – oferta z konfiguratora%s', $row['number'], $contact['email'] ? ' – ' . $contact['email'] : '' ) ),
			'post_content' => wp_slash( multi3d_quote_inquiry_content( $row, $quote_post, $events, $contact ) ),
		);
		if ( $created ) {
			$post_id = wp_insert_post( $post, true );
		} else {
			$post['ID'] = $post_id;
			$post_id    = wp_update_post( $post, true );
		}
		if ( is_wp_error( $post_id ) || ! $post_id ) {
			return new WP_Error( 'storage_failed' );
		}
		if ( $created ) {
			update_post_meta( $post_id, MULTI3D_QUOTE_INQUIRY_KEY, $row['id'] );
			update_post_meta( $post_id, '_multi3d_source', 'quote' );
			update_post_meta( $post_id, '_multi3d_quote_id', $row['id'] );
			update_post_meta( $post_id, '_multi3d_enquiry_number', $row['number'] );
			update_post_meta( $post_id, '_multi3d_owner', $row['owner_hash'] );
			update_post_meta( $post_id, '_multi3d_share_id', (string) $row['share_id'] );
			update_post_meta( $post_id, '_multi3d_configuration_url', (string) get_post_meta( $quote_post, '_multi3d_configuration_url', true ) );
			// The inquiry keeps its own copy: the quotation record and its files expire after 60 days.
			update_post_meta( $post_id, '_multi3d_quote', wp_slash( $quote_json ) );
			update_post_meta(
				$post_id,
				'_multi3d_visualizations',
				wp_slash(
					wp_json_encode(
						array(
							'quote_id'   => $row['id'],
							'pdf'        => 'quote.pdf',
							// The gallery images in gallery order: files, gallery ids and how each was made.
							'gallery'    => multi3d_quote_gallery_references( $row['id'], $quote_post ),
							'renderings' => json_decode( (string) get_post_meta( $quote_post, '_multi3d_renderings', true ), true ),
						)
					)
				)
			);
		}
		update_post_meta( $post_id, '_multi3d_contact', wp_slash( wp_json_encode( $contact ) ) );
		update_post_meta( $post_id, '_multi3d_deliveries', wp_slash( wp_json_encode( $events ) ) );
		update_post_meta( $post_id, '_multi3d_delivery', $delivery );
		// Check that the record is really there before anything is handed to the customer.
		if ( (string) get_post_meta( $post_id, MULTI3D_QUOTE_INQUIRY_KEY, true ) !== $row['id'] || $delivery !== get_post_meta( $post_id, '_multi3d_delivery', true ) ) {
			return new WP_Error( 'storage_failed' );
		}
		do_action( 'multi3d_quote_inquiry_registered', $post_id, $row, $method, $created );
		return array(
			'post_id'  => (int) $post_id,
			'event'    => $event['id'],
			'created'  => $created,
			'delivery' => $delivery,
		);
	} finally {
		multi3d_release_lock( $lock );
	}
}

/** A single-use, one-hour claim for the cart hand-off (only its hash is kept). */
function multi3d_rest_cart_claim( WP_REST_Request $request ) {
	$row = multi3d_owned_quote( $request['id'], multi3d_bff_owner( $request ) );
	if ( ! $row || 'reserved' === $row['status'] ) {
		return multi3d_error( 'quote_not_found', 404 );
	}
	$claim = multi3d_random_token();
	set_transient( 'multi3d_claim_' . hash( 'sha256', $claim ), $row['id'], MULTI3D_CART_CLAIM_SECONDS );
	return multi3d_json( array( 'claim' => $claim ) );
}

/** Takes (and invalidates) a cart claim: the quotation id it was issued for, or null. */
function multi3d_take_cart_claim( $claim ) {
	if ( ! is_string( $claim ) || ! preg_match( MULTI3D_TOKEN_RE, $claim ) ) {
		return null;
	}
	$key = 'multi3d_claim_' . hash( 'sha256', $claim );
	$id  = get_transient( $key );
	delete_transient( $key );
	return is_string( $id ) && preg_match( MULTI3D_UUID_RE, $id ) ? $id : null;
}

add_action(
	'rest_api_init',
	function () {
		$uuid  = '(?P<id>[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})';
		$route = function ( $path, $methods, $callback ) {
			register_rest_route(
				'multi3d/v1',
				$path,
				array(
					'methods'             => $methods,
					'callback'            => $callback,
					'permission_callback' => 'multi3d_bff_verify',
				)
			);
		};
		$route( '/quotes', 'POST', 'multi3d_rest_reserve_quote' );
		$route( '/quotes', 'GET', 'multi3d_rest_list_quotes' );
		$route( '/quotes/' . $uuid, 'PUT', 'multi3d_rest_store_quote' );
		$route( '/quotes/' . $uuid . '/pdf', 'POST', 'multi3d_rest_store_pdf' );
		$route( '/quotes/' . $uuid . '/pdf', 'GET', 'multi3d_rest_get_pdf' );
		$route( '/quotes/' . $uuid . '/renderings/(?P<index>[1-6])', 'POST', 'multi3d_rest_store_rendering' );
		$route( '/quotes/' . $uuid . '/email', 'POST', 'multi3d_rest_email_quote' );
		$route( '/quotes/' . $uuid . '/inquiry', 'POST', 'multi3d_rest_quote_inquiry' );
		$route( '/quotes/' . $uuid . '/cart-claim', 'POST', 'multi3d_rest_cart_claim' );
	}
);

/** Deletes a quotation row with its record, files and configuration link (not used for ordered ones). */
function multi3d_delete_quote_row( array $row ) {
	global $wpdb;
	if ( ! empty( $row['post_id'] ) ) {
		wp_delete_post( (int) $row['post_id'], true );
	}
	multi3d_delete_quote_files( $row['id'] );
	$wpdb->delete( multi3d_table( 'shared_configs' ), array( 'quote_id' => $row['id'] ) );
	$wpdb->delete( multi3d_table( 'quotes' ), array( 'id' => $row['id'] ) );
}

/**
 * Daily: deletes expired temporary quotations (record, files, configuration link) and abandoned
 * reservations. Ordered quotations, their link and everything their order references are kept.
 */
function multi3d_purge_quotes() {
	global $wpdb;
	$table   = multi3d_table( 'quotes' );
	$expired = $wpdb->get_results(
		$wpdb->prepare( "SELECT * FROM {$table} WHERE status IN ('reserved','stored') AND expires_at < %s LIMIT 500", multi3d_now_utc() ), // phpcs:ignore WordPress.DB.PreparedSQL.InterpolatedNotPrepared
		ARRAY_A
	);
	foreach ( $expired ? $expired : array() as $row ) {
		multi3d_delete_quote_row( $row );
	}

	// Legacy quotations (CPT only, before the quotation table): same 60-day rule as before.
	$legacy = get_posts(
		array(
			'post_type'      => MULTI3D_QUOTE_POST_TYPE,
			'post_status'    => 'any',
			'posts_per_page' => 200,
			'fields'         => 'ids',
			'meta_query'     => array( // phpcs:ignore WordPress.DB.SlowDBQuery
				array(
					'key'   => '_multi3d_quote_status',
					'value' => 'temporary',
				),
				array(
					'key'     => '_multi3d_quote_expires',
					'value'   => time(),
					'compare' => '<',
					'type'    => 'NUMERIC',
				),
			),
		)
	);
	foreach ( $legacy ? $legacy : array() as $post_id ) {
		wp_delete_post( $post_id, true ); // Legacy files: see before_delete_post below.
	}

	// Unreferenced file directories (a failed save, a record deleted without its files), once a day old.
	$dirs = glob( multi3d_quotes_root() . '/*', GLOB_ONLYDIR );
	foreach ( $dirs ? $dirs : array() as $dir ) {
		$key = basename( $dir );
		if ( filemtime( $dir ) >= time() - DAY_IN_SECONDS ) {
			continue;
		}
		if ( preg_match( MULTI3D_UUID_RE, $key ) && ! $wpdb->get_var( $wpdb->prepare( "SELECT id FROM {$table} WHERE id = %s", $key ) ) ) { // phpcs:ignore WordPress.DB.PreparedSQL.InterpolatedNotPrepared
			multi3d_delete_quote_files( $key );
		} elseif ( preg_match( MULTI3D_QUOTE_LEGACY_NUMBER_RE, $key ) && ! multi3d_find_legacy_quote( $key ) ) {
			multi3d_delete_quote_files( $key );
		}
	}
}
add_action( 'multi3d_purge_quotes', 'multi3d_purge_quotes', 10 );

function multi3d_find_legacy_quote( $number ) {
	$posts = get_posts(
		array(
			'post_type'      => MULTI3D_QUOTE_POST_TYPE,
			'post_status'    => 'any',
			'title'          => $number,
			'posts_per_page' => 1,
			'fields'         => 'ids',
		)
	);
	return $posts ? (int) $posts[0] : 0;
}

/** Removes the file directory of a quotation (by id, or legacy number). */
function multi3d_delete_quote_files( $key ) {
	if ( ! preg_match( MULTI3D_UUID_RE, (string) $key ) && ! preg_match( MULTI3D_QUOTE_LEGACY_NUMBER_RE, (string) $key ) ) {
		return;
	}
	$dir   = multi3d_quote_dir( $key );
	$files = glob( $dir . '/*' );
	foreach ( $files ? $files : array() as $file ) {
		wp_delete_file( $file );
	}
	@rmdir( $dir ); // phpcs:ignore WordPress.PHP.NoSilencedErrors, WordPress.WP.AlternativeFunctions
}

/** A deleted legacy quotation record (purge or by staff) takes its files with it. */
add_action(
	'before_delete_post',
	function ( $post_id ) {
		if ( get_post_type( $post_id ) === MULTI3D_QUOTE_POST_TYPE && ! get_post_meta( $post_id, '_multi3d_quote_id', true ) ) {
			multi3d_delete_quote_files( get_the_title( $post_id ) );
		}
	}
);

/**
 * Remembers the quotation of the order being placed. The cart form carries a single-use claim issued to
 * the quotation's owner (never a quotation number, which anyone could type).
 */
add_action(
	'multi3d_cart_request',
	function ( array $order ) {
		$id = multi3d_take_cart_claim( $order['quoteClaim'] ?? null );
		if ( $id && WC()->session ) {
			WC()->session->set( 'multi3d_quote_id', $id );
		}
	}
);

/**
 * When the order is placed: the quotation and its configuration link are marked "ordered" (never
 * purged) and the order gets its own copy of the quotation (configuration + agreed pricing snapshot).
 */
add_action(
	'woocommerce_checkout_create_order',
	function ( $order ) {
		global $wpdb;
		$id = WC()->session ? WC()->session->get( 'multi3d_quote_id' ) : null;
		if ( ! is_string( $id ) || ! preg_match( MULTI3D_UUID_RE, $id ) ) {
			return;
		}
		$table = multi3d_table( 'quotes' );
		$row   = $wpdb->get_row( $wpdb->prepare( "SELECT * FROM {$table} WHERE id = %s", $id ), ARRAY_A ); // phpcs:ignore WordPress.DB.PreparedSQL.InterpolatedNotPrepared
		if ( $row && 'reserved' !== $row['status'] ) {
			$wpdb->update( $table, array( 'status' => 'ordered', 'expires_at' => null ), array( 'id' => $id ) );
			$wpdb->update( multi3d_table( 'shared_configs' ), array( 'status' => 'ordered', 'expires_at' => null ), array( 'quote_id' => $id ) );
			$order->update_meta_data( '_multi3d_quote_id', $id );
			$order->update_meta_data( '_multi3d_quote_number', $row['number'] );
			$order->update_meta_data( '_multi3d_quote', get_post_meta( (int) $row['post_id'], '_multi3d_quote', true ) );
		}
		WC()->session->set( 'multi3d_quote_id', null );
	}
);
