<?php
/**
 * Sales enquiries ("Przekaż do działu sprzedaży"): arrangements that cannot be bought now (a product or
 * component unavailable, out of stock, unpriced) are sent to the sales department instead of the cart.
 *
 * POST /multi3d/v1/enquiries (signed by the configurator's server, includes/bff.php) with the customer's
 * contact data, the complete configuration (stored as an immutable shared configuration whose link the
 * message contains), current prices and the availability problems, and an idempotency key.
 *
 * - Stored as a private `multi3d_enquiry` record (visible to shop managers in the admin only).
 * - E-mailed to MULTI3D_SALES_EMAIL (wp-config.php; several addresses separated by commas). When it is not
 *   defined, the site's administrator address (Settings → General) is used. Reply-To is the customer.
 * - The same idempotency key returns the first enquiry (no second message); a failed delivery is retried
 *   with the same key.
 *
 * @package multi3d
 */

defined( 'ABSPATH' ) || exit;

const MULTI3D_ENQUIRY_POST_TYPE          = 'multi3d_enquiry';
const MULTI3D_ENQUIRIES_PER_HOUR         = 5;
const MULTI3D_ENQUIRIES_PER_DAY_SESSION  = 10;
const MULTI3D_ENQUIRY_MAX_TEXT           = 60000;

add_action(
	'init',
	function () {
		register_post_type(
			MULTI3D_ENQUIRY_POST_TYPE,
			array(
				'label'           => __( 'Configurator enquiries', 'multi3d' ),
				'public'          => false,
				'show_ui'         => true,
				'show_in_menu'    => 'woocommerce',
				'show_in_rest'    => false,
				'supports'        => array( 'title', 'editor' ),
				'capability_type' => 'shop_order',
				'map_meta_cap'    => true,
				'capabilities'    => array( 'create_posts' => 'do_not_allow' ),
			)
		);
	}
);

/** Recipients of sales enquiries. */
function multi3d_sales_recipients() {
	$configured = defined( 'MULTI3D_SALES_EMAIL' ) && is_string( MULTI3D_SALES_EMAIL ) ? MULTI3D_SALES_EMAIL : '';
	$list       = array_filter( array_map( 'sanitize_email', array_map( 'trim', explode( ',', $configured ) ) ), 'is_email' );
	if ( array() === $list ) {
		$admin = sanitize_email( (string) get_option( 'admin_email' ) );
		$list  = is_email( $admin ) ? array( $admin ) : array();
	}
	return array_values( $list );
}

function multi3d_find_enquiry( $key_hash ) {
	$ids = get_posts(
		array(
			'post_type'      => MULTI3D_ENQUIRY_POST_TYPE,
			'post_status'    => 'private',
			'posts_per_page' => 1,
			'fields'         => 'ids',
			'meta_key'       => '_multi3d_idempotency', // phpcs:ignore WordPress.DB.SlowDBQuery.slow_db_query_meta_key
			'meta_value'     => $key_hash, // phpcs:ignore WordPress.DB.SlowDBQuery.slow_db_query_meta_value
		)
	);
	return $ids ? (int) $ids[0] : 0;
}

function multi3d_send_enquiry( $post_id ) {
	$recipients = multi3d_sales_recipients();
	if ( array() === $recipients ) {
		return false;
	}
	$contact = json_decode( (string) get_post_meta( $post_id, '_multi3d_contact', true ), true );
	$number  = (string) get_post_meta( $post_id, '_multi3d_enquiry_number', true );
	$site    = wp_specialchars_decode( get_bloginfo( 'name' ), ENT_QUOTES );
	$headers = array( 'Content-Type: text/plain; charset=UTF-8' );
	if ( is_array( $contact ) && is_email( $contact['email'] ?? '' ) ) {
		$name      = preg_replace( '/[\r\n"<>]/', '', (string) ( $contact['name'] ?? '' ) );
		$headers[] = sprintf( 'Reply-To: %s <%s>', $name, $contact['email'] );
	}
	$subject = sprintf( 'Zapytanie %s z konfiguratora – %s', $number, $site );
	$body    = (string) get_post_field( 'post_content', $post_id, 'raw' );
	$sent    = wp_mail( $recipients, $subject, $body, $headers );
	update_post_meta( $post_id, '_multi3d_delivered', $sent ? gmdate( 'c' ) : '' );
	return $sent;
}

function multi3d_rest_create_enquiry( WP_REST_Request $request ) {
	$owner = multi3d_bff_owner( $request );
	if ( null === $owner ) {
		return multi3d_error( 'no_session', 401 );
	}
	$body = $request->get_json_params();
	$body = is_array( $body ) ? $body : array();
	$key  = (string) ( $body['idempotency_key'] ?? '' );
	if ( ! preg_match( MULTI3D_UUID_RE, $key ) ) {
		return multi3d_error( 'invalid_request', 400 );
	}
	// Scoped to the session: another session cannot read or replay someone else's enquiry.
	$key_hash = hash( 'sha256', $owner . '|' . $key );
	$existing = multi3d_find_enquiry( $key_hash );
	if ( $existing ) {
		$delivered = '' !== (string) get_post_meta( $existing, '_multi3d_delivered', true ) || multi3d_send_enquiry( $existing );
		$number    = (string) get_post_meta( $existing, '_multi3d_enquiry_number', true );
		return $delivered ? multi3d_json( array( 'number' => $number, 'duplicate' => true ) ) : multi3d_error( 'email_failed', 502 );
	}

	$contact = is_array( $body['contact'] ?? null ) ? $body['contact'] : array();
	$email   = sanitize_email( (string) ( $contact['email'] ?? '' ) );
	$name    = sanitize_text_field( (string) ( $contact['name'] ?? '' ) );
	$text    = is_string( $body['text'] ?? null ) ? $body['text'] : '';
	$share   = is_array( $body['share'] ?? null ) ? $body['share'] : array();
	if ( ! is_email( $email ) || '' === $name || '' === $text || strlen( $text ) > MULTI3D_ENQUIRY_MAX_TEXT ) {
		return multi3d_error( 'invalid_contact', 422 );
	}
	if ( ! preg_match( MULTI3D_HASH_RE, (string) ( $share['token_hash'] ?? '' ) ) || ! multi3d_valid_snapshot( $share['snapshot'] ?? null ) ) {
		return multi3d_error( 'snapshot_invalid', 422 );
	}
	if ( array() === multi3d_sales_recipients() ) {
		return multi3d_error( 'sales_email_not_configured', 503 );
	}
	if ( multi3d_rate_limited( 'enquiry_ip', multi3d_bff_client_ip( $request ), MULTI3D_ENQUIRIES_PER_HOUR, HOUR_IN_SECONDS )
		|| multi3d_rate_limited( 'enquiry_s', $owner, MULTI3D_ENQUIRIES_PER_DAY_SESSION, DAY_IN_SECONDS ) ) {
		return multi3d_error( 'rate_limited', 429 );
	}

	// The configuration link: an immutable snapshot, like a shared configuration (kept 60 days).
	$share_row = multi3d_insert_share( $share['token_hash'], $share['snapshot'], (int) ( $share['schema_version'] ?? 1 ), $owner );
	if ( ! $share_row ) {
		return multi3d_error( 'storage_failed', 500 );
	}

	// An existing quotation of this session, by its id (never by a number someone could type).
	$quote_number = '—';
	$quote_id     = is_string( $body['quote_id'] ?? null ) ? $body['quote_id'] : '';
	if ( $quote_id && preg_match( MULTI3D_UUID_RE, $quote_id ) ) {
		$row = multi3d_owned_quote( $quote_id, $owner );
		if ( $row ) {
			$quote_number = $row['number'];
		}
	}

	$number  = 'ZP-' . gmdate( 'Ymd' ) . '-' . strtoupper( substr( multi3d_random_token(), 0, 6 ) );
	$number  = preg_replace( '/[^A-Z0-9-]/', 'X', $number );
	$content = str_replace( '{{quote}}', $quote_number, $text );
	$content = "Numer zapytania: {$number}\n\n" . wp_check_invalid_utf8( $content );
	$post_id = wp_insert_post(
		array(
			'post_type'    => MULTI3D_ENQUIRY_POST_TYPE,
			'post_status'  => 'private',
			'post_title'   => sprintf( '%s – %s', $number, $name ),
			'post_content' => $content,
		),
		true
	);
	if ( is_wp_error( $post_id ) ) {
		return multi3d_error( 'storage_failed', 500 );
	}
	update_post_meta( $post_id, '_multi3d_idempotency', $key_hash );
	update_post_meta( $post_id, '_multi3d_enquiry_number', $number );
	update_post_meta( $post_id, '_multi3d_owner', $owner );
	update_post_meta( $post_id, '_multi3d_contact', wp_json_encode( array( 'name' => $name, 'email' => $email, 'phone' => sanitize_text_field( (string) ( $contact['phone'] ?? '' ) ) ) ) );
	update_post_meta( $post_id, '_multi3d_share_id', is_array( $share_row ) ? ( $share_row['id'] ?? '' ) : '' );
	update_post_meta( $post_id, '_multi3d_quote_id', $quote_id );
	update_post_meta( $post_id, '_multi3d_decision', sanitize_key( (string) ( $body['decision'] ?? '' ) ) );
	update_post_meta( $post_id, '_multi3d_enquiry', wp_json_encode( array( 'evaluation' => $body['evaluation'] ?? null, 'modules' => $body['modules'] ?? null ) ) );

	return multi3d_send_enquiry( $post_id ) ? multi3d_json( array( 'number' => $number ), 201 ) : multi3d_error( 'email_failed', 502 );
}

add_action(
	'rest_api_init',
	function () {
		register_rest_route(
			'multi3d/v1',
			'/enquiries',
			array(
				'methods'             => 'POST',
				'callback'            => 'multi3d_rest_create_enquiry',
				'permission_callback' => 'multi3d_bff_verify',
			)
		);
	}
);
