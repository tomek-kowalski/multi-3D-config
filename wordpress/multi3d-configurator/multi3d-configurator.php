<?php
/**
 * Plugin Name: Multi 3D Configurator – WooCommerce bridge
 * Description: Adds furniture configured in the multi-furniture 3D configurator to the customer's own WooCommerce cart (signed, validated, all-or-nothing), keeps the configuration with cart lines and orders, and records sales enquiries for arrangements that cannot be bought now. It currently sends no e-mail (e-mail delivery is a concept for now).
 * Version: 0.3.0
 * Requires Plugins: woocommerce
 * Text Domain: multi3d
 * Domain Path: /languages
 *
 * Cart hand-off (guest checkout, no account needed):
 * 1. The configurator's server rebuilds the order from the customer's arrangement, re-reads current prices
 *    and stock, and signs the payload: multi3d_signature = hex HMAC-SHA256(MULTI3D_BFF_SECRET,
 *    "multi3d-cart-v2\n" . multi3d_order). The browser posts both fields as a top-level form to
 *    https://shop/?multi3d-cart=1, so the cart is the customer's own WooCommerce session and its existing
 *    contents are kept.
 * 2. This plugin rejects unsigned, altered or expired payloads (15 minutes) and accepts each transfer id
 *    once (a repeated post from the same session just shows the cart: retries and double clicks are safe).
 * 3. Every line is checked first (product exists, published and purchasable, stock for the total
 *    quantity including what is already in the cart, backorder rules); only when all lines pass are they
 *    added, and if WooCommerce still refuses one, the lines already added are removed again.
 * 4. Each line keeps the module id, configuration template, main product SKU and transfer id, sealed by a
 *    line token (HMAC over transfer, module, SKU, quantity, note and the module's line count). Lines whose
 *    token no longer matches (quantity changed, a line of the module removed, data forged through an API)
 *    lose the configuration metadata of their whole module and remain ordinary products. Standalone
 *    purchases of the same products stay possible; they never carry configurator metadata.
 * 5. On checkout the order keeps the configuration (line meta and the arrangement document).
 *
 * Quotations, shared configurations and sales enquiries are served only to the configurator's server
 * (backend-for-frontend), which signs every request (includes/bff.php).
 *
 * wp-config.php:
 *     define( 'MULTI3D_BFF_SECRET', '<at least 32 random characters, the same as the configurator server>' );
 * Optional: MULTI3D_ALLOWED_ORIGIN for cross-origin Store API reads from the configurator's origin.
 */

defined( 'ABSPATH' ) || exit;

const MULTI3D_ORDER_FIELD          = 'multi3d_order';
const MULTI3D_SIGNATURE_FIELD      = 'multi3d_signature';
const MULTI3D_MAX_BYTES            = 1048576;
const MULTI3D_SESSION_KEY          = 'multi3d_arrangement';
const MULTI3D_TRANSFERS_KEY        = 'multi3d_transfers';
const MULTI3D_CART_ITEM_KEY        = 'multi3d';
const MULTI3D_CART_SIGNATURE       = 'multi3d-cart-v2';
const MULTI3D_LINE_TOKEN_VERSION   = 'multi3d-line-v1';
const MULTI3D_MAX_LINE_QUANTITY    = 999;
const MULTI3D_SKU_RE               = '/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/';
const MULTI3D_MODULE_ID_RE         = '/^[A-Za-z0-9_.:-]{1,80}$/';

require_once __DIR__ . '/includes/bff.php';
require_once __DIR__ . '/includes/shares.php';
require_once __DIR__ . '/includes/quotes.php';
require_once __DIR__ . '/includes/enquiries.php';
require_once __DIR__ . '/includes/ai-budget.php';
register_activation_hook( __FILE__, 'multi3d_install_schema' );
register_activation_hook( __FILE__, 'multi3d_schedule_quote_purge' );
register_deactivation_hook( __FILE__, 'multi3d_unschedule_quote_purge' );

add_action(
	'init',
	function () {
		load_plugin_textdomain( 'multi3d', false, dirname( plugin_basename( __FILE__ ) ) . '/languages' );
	}
);
add_action( 'wp_loaded', 'multi3d_handle_cart_request', 20 );

function multi3d_secret() {
	return defined( 'MULTI3D_BFF_SECRET' ) && is_string( MULTI3D_BFF_SECRET ) && strlen( MULTI3D_BFF_SECRET ) >= 32 ? MULTI3D_BFF_SECRET : null;
}

/** Verifies and decodes a posted cart payload. Returns the order array or a WP_Error. */
function multi3d_verify_cart_payload( $raw, $signature, $now = null ) {
	$secret = multi3d_secret();
	if ( null === $secret ) {
		return new WP_Error( 'not_configured', __( 'The configurator connection is not configured.', 'multi3d' ) );
	}
	if ( ! is_string( $raw ) || '' === $raw || strlen( $raw ) > MULTI3D_MAX_BYTES || ! is_string( $signature ) || ! preg_match( '/^[0-9a-f]{64}$/', $signature ) ) {
		return new WP_Error( 'invalid', __( 'The configuration could not be read.', 'multi3d' ) );
	}
	if ( ! hash_equals( hash_hmac( 'sha256', MULTI3D_CART_SIGNATURE . "\n" . $raw, $secret ), $signature ) ) {
		return new WP_Error( 'signature', __( 'The configuration could not be verified. Please return to the configurator and try again.', 'multi3d' ) );
	}
	$order = json_decode( $raw, true );
	if ( ! is_array( $order ) || ( $order['format'] ?? '' ) !== 'multi3d-order' || 2 !== ( $order['schemaVersion'] ?? null ) || ! is_array( $order['modules'] ?? null ) ) {
		return new WP_Error( 'format', __( 'Unsupported configuration format.', 'multi3d' ) );
	}
	$now = null === $now ? time() : $now;
	if ( ! is_int( $order['expiresAt'] ?? null ) || $order['expiresAt'] < $now || ! is_int( $order['issuedAt'] ?? null ) || $order['issuedAt'] > $now + 300 ) {
		return new WP_Error( 'expired', __( 'This configuration hand-off has expired. Please return to the configurator and try again.', 'multi3d' ) );
	}
	if ( ! is_string( $order['transferId'] ?? null ) || ! preg_match( MULTI3D_UUID_RE, $order['transferId'] ) ) {
		return new WP_Error( 'format', __( 'Unsupported configuration format.', 'multi3d' ) );
	}
	return $order;
}

/** The validated lines of a verified order: [ module, sku, quantity, note, product ]. */
function multi3d_order_lines( array $order ) {
	$lines  = array();
	$errors = array();
	foreach ( $order['modules'] as $module ) {
		$module_id = is_array( $module ) ? (string) ( $module['moduleId'] ?? '' ) : '';
		if ( ! preg_match( MULTI3D_MODULE_ID_RE, $module_id ) || ! is_array( $module['items'] ?? null ) || array() === $module['items'] ) {
			$errors[] = __( 'The configuration could not be read.', 'multi3d' );
			continue;
		}
		$context = array(
			'module_id'   => $module_id,
			'type'        => sanitize_key( (string) ( $module['typeId'] ?? '' ) ),
			'product_sku' => preg_match( MULTI3D_SKU_RE, (string) ( $module['productSku'] ?? '' ) ) ? (string) $module['productSku'] : '',
			'lines'       => count( $module['items'] ),
		);
		foreach ( $module['items'] as $item ) {
			$sku      = is_array( $item ) ? (string) ( $item['sku'] ?? '' ) : '';
			$quantity = is_array( $item ) ? ( $item['quantity'] ?? 0 ) : 0;
			if ( ! preg_match( MULTI3D_SKU_RE, $sku ) || ! is_int( $quantity ) || $quantity < 1 || $quantity > MULTI3D_MAX_LINE_QUANTITY ) {
				$errors[] = __( 'The configuration could not be read.', 'multi3d' );
				continue;
			}
			$product_id = wc_get_product_id_by_sku( $sku );
			$product    = $product_id ? wc_get_product( $product_id ) : null;
			$lines[]    = array(
				'context'  => $context,
				'sku'      => $sku,
				'quantity' => $quantity,
				'note'     => sanitize_text_field( (string) ( $item['note'] ?? '' ) ),
				'product'  => $product,
			);
		}
	}
	return array( $lines, $errors );
}

/**
 * Checks every line before anything is added: existence, purchasability (published, priced), stock for
 * the total demand per stock owner including the customer's current cart, backorder rules.
 */
function multi3d_validate_lines( array $lines ) {
	$errors = array();
	$demand = array();
	foreach ( $lines as $line ) {
		$product = $line['product'];
		if ( ! $product ) {
			/* translators: %s: SKU */
			$errors[] = sprintf( __( 'Product %s does not exist in the shop.', 'multi3d' ), esc_html( $line['sku'] ) );
			continue;
		}
		if ( ! $product->is_purchasable() || 'publish' !== get_post_status( $product->get_parent_id() ? $product->get_parent_id() : $product->get_id() ) ) {
			/* translators: %s: product name */
			$errors[] = sprintf( __( '%s cannot be purchased at the moment.', 'multi3d' ), esc_html( $product->get_name() ) );
			continue;
		}
		if ( ! $product->is_in_stock() ) {
			/* translators: %s: product name */
			$errors[] = sprintf( __( '%s is out of stock.', 'multi3d' ), esc_html( $product->get_name() ) );
			continue;
		}
		if ( $product->managing_stock() ) {
			$owner            = $product->get_stock_managed_by_id();
			$demand[ $owner ] = array(
				'product'  => $product,
				'quantity' => ( $demand[ $owner ]['quantity'] ?? 0 ) + $line['quantity'],
			);
		}
	}
	$in_cart = WC()->cart ? WC()->cart->get_cart_item_quantities() : array();
	foreach ( $demand as $owner => $entry ) {
		$product  = $entry['product'];
		$required = $entry['quantity'] + (int) ( $in_cart[ $owner ] ?? 0 );
		if ( ! $product->backorders_allowed() && $required > (int) $product->get_stock_quantity() ) {
			/* translators: 1: product name, 2: required quantity, 3: available quantity */
			$errors[] = sprintf( __( 'Not enough %1$s in stock: %2$d required (including your cart), %3$d available.', 'multi3d' ), esc_html( $product->get_name() ), $required, max( 0, (int) $product->get_stock_quantity() ) );
		}
	}
	return $errors;
}

/** HMAC seal of one configurator cart line. */
function multi3d_line_token( $transfer_id, array $context, $sku, $quantity, $note ) {
	$secret = multi3d_secret();
	if ( null === $secret ) {
		return '';
	}
	$data = implode( "\n", array( MULTI3D_LINE_TOKEN_VERSION, $transfer_id, $context['module_id'], (string) $context['lines'], $sku, (string) $quantity, $note ) );
	return hash_hmac( 'sha256', $data, $secret );
}

function multi3d_handle_cart_request() {
	if ( ! isset( $_GET['multi3d-cart'] ) || 'POST' !== ( $_SERVER['REQUEST_METHOD'] ?? '' ) || ! function_exists( 'WC' ) ) {
		return;
	}
	// phpcs:disable WordPress.Security.NonceVerification, WordPress.Security.ValidatedSanitizedInput -- authenticated by the HMAC signature.
	$raw       = isset( $_POST[ MULTI3D_ORDER_FIELD ] ) ? wp_unslash( $_POST[ MULTI3D_ORDER_FIELD ] ) : '';
	$signature = isset( $_POST[ MULTI3D_SIGNATURE_FIELD ] ) ? wp_unslash( $_POST[ MULTI3D_SIGNATURE_FIELD ] ) : '';
	// phpcs:enable
	$order = multi3d_verify_cart_payload( $raw, $signature );
	if ( is_wp_error( $order ) ) {
		multi3d_fail( array( $order->get_error_message() ) );
	}
	$result = multi3d_apply_cart_transfer( $order );
	if ( ! $result['ok'] ) {
		multi3d_fail( $result['errors'] );
	}
	wc_add_notice( $result['duplicate'] ? __( 'This configuration is already in your cart.', 'multi3d' ) : __( 'Your configuration has been added to the cart.', 'multi3d' ), $result['duplicate'] ? 'notice' : 'success' );
	wp_safe_redirect( wc_get_cart_url() );
	exit;
}

/**
 * Adds a verified transfer to the current customer's cart, all lines or none.
 * Returns array( 'ok' => bool, 'duplicate' => bool, 'errors' => string[], 'keys' => string[] ).
 */
function multi3d_apply_cart_transfer( array $order ) {
	if ( null === WC()->session ) {
		WC()->initialize_session();
	}
	if ( ! WC()->session->has_session() ) {
		WC()->session->set_customer_session_cookie( true );
	}
	if ( null === WC()->cart ) {
		wc_load_cart();
	}

	// Each transfer once. The same session posting it again (double click, back button) just sees its cart.
	$transfer_id = $order['transferId'];
	$owner       = hash( 'sha256', (string) multi3d_customer_session_id() );
	$used_key    = 'multi3d_tx_' . $transfer_id;
	$used_by     = get_transient( $used_key );
	if ( false !== $used_by ) {
		return hash_equals( (string) $used_by, $owner )
			? array( 'ok' => true, 'duplicate' => true, 'errors' => array(), 'keys' => array() )
			: array( 'ok' => false, 'duplicate' => false, 'errors' => array( __( 'This configuration hand-off has already been used. Please return to the configurator and try again.', 'multi3d' ) ), 'keys' => array() );
	}

	list( $lines, $errors ) = multi3d_order_lines( $order );
	if ( array() === $lines ) {
		$errors[] = __( 'The configuration could not be read.', 'multi3d' );
	}
	$errors = array_merge( $errors, multi3d_validate_lines( $lines ) );
	if ( array() !== $errors ) {
		return array( 'ok' => false, 'duplicate' => false, 'errors' => array_values( array_unique( $errors ) ), 'keys' => array() );
	}

	// Reserve the transfer id before adding (a concurrent second post then sees it as used).
	set_transient( $used_key, $owner, DAY_IN_SECONDS );

	// Lets the quotation module link the order to a stored quotation (includes/quotes.php).
	do_action( 'multi3d_cart_request', $order );

	$added = array();
	foreach ( $lines as $line ) {
		$product = $line['product'];
		$data    = array(
			MULTI3D_CART_ITEM_KEY => array_merge(
				$line['context'],
				array(
					'note'        => $line['note'],
					'transfer_id' => $transfer_id,
					'quantity'    => $line['quantity'],
					'token'       => multi3d_line_token( $transfer_id, $line['context'], $line['sku'], $line['quantity'], $line['note'] ),
				)
			),
		);
		try {
			$key = $product->is_type( 'variation' )
				? WC()->cart->add_to_cart( $product->get_parent_id(), $line['quantity'], $product->get_id(), $product->get_variation_attributes(), $data )
				: WC()->cart->add_to_cart( $product->get_id(), $line['quantity'], 0, array(), $data );
		} catch ( Exception $e ) {
			$key = false;
		}
		if ( ! $key ) {
			// All or nothing: remove what this transfer added; WooCommerce has added its own notice.
			foreach ( $added as $added_key ) {
				WC()->cart->remove_cart_item( $added_key );
			}
			delete_transient( $used_key );
			return array( 'ok' => false, 'duplicate' => false, 'errors' => array( __( 'Your configuration could not be added to the cart. Nothing was added.', 'multi3d' ) ), 'keys' => array() );
		}
		$added[] = $key;
	}

	// Keep the full arrangement for the order, per transfer (several configurations may share a cart).
	$transfers = WC()->session->get( MULTI3D_TRANSFERS_KEY );
	$transfers = is_array( $transfers ) ? array_slice( $transfers, -9, null, true ) : array();
	if ( is_array( $order['arrangement'] ?? null ) ) {
		$transfers[ $transfer_id ] = array(
			'arrangement'   => wp_json_encode( $order['arrangement'] ),
			'confirmations' => array_values( array_filter( (array) ( $order['acceptedConfirmations'] ?? array() ), 'is_string' ) ),
		);
		WC()->session->set( MULTI3D_SESSION_KEY, $transfers[ $transfer_id ]['arrangement'] );
	}
	WC()->session->set( MULTI3D_TRANSFERS_KEY, $transfers );
	return array( 'ok' => true, 'duplicate' => false, 'errors' => array(), 'keys' => $added );
}

/** The WooCommerce customer session id (guests included). */
function multi3d_customer_session_id() {
	if ( method_exists( WC()->session, 'get_customer_id' ) ) {
		return WC()->session->get_customer_id();
	}
	return WC()->session->id ?? '';
}

function multi3d_fail( array $messages ) {
	// The messages live in the customer's shop session: start it if the hand-off was refused before that,
	// so the cart page explains what happened instead of showing an unexplained empty cart.
	if ( function_exists( 'WC' ) && WC() ) {
		if ( null === WC()->session ) {
			WC()->initialize_session();
		}
		if ( WC()->session && ! WC()->session->has_session() ) {
			WC()->session->set_customer_session_cookie( true );
		}
	}
	if ( function_exists( 'wc_add_notice' ) ) {
		foreach ( $messages as $message ) {
			wc_add_notice( $message, 'error' );
		}
	}
	wp_safe_redirect( function_exists( 'wc_get_cart_url' ) ? wc_get_cart_url() : home_url( '/' ) );
	exit;
}

/** True when the line carries configurator metadata whose seal matches its current state. */
function multi3d_line_is_sealed( array $cart_item ) {
	$meta = $cart_item[ MULTI3D_CART_ITEM_KEY ] ?? null;
	if ( ! is_array( $meta ) || ! is_string( $meta['token'] ?? null ) || ! is_string( $meta['transfer_id'] ?? null ) || ! isset( $meta['module_id'], $meta['lines'] ) ) {
		return false;
	}
	$product = $cart_item['data'] ?? null;
	$sku     = $product instanceof WC_Product ? $product->get_sku() : '';
	$expect  = multi3d_line_token( $meta['transfer_id'], $meta, $sku, (int) ( $cart_item['quantity'] ?? 0 ), (string) ( $meta['note'] ?? '' ) );
	return '' !== $expect && hash_equals( $expect, $meta['token'] );
}

/**
 * Cart integrity, on every cart load (classic pages, Store API, GraphQL): configurator metadata is kept
 * only on complete, unmodified modules. Anything else becomes an ordinary product line.
 */
function multi3d_enforce_cart_integrity( $cart ) {
	if ( ! $cart instanceof WC_Cart ) {
		return;
	}
	$groups = array();
	foreach ( $cart->get_cart() as $key => $item ) {
		if ( ! isset( $item[ MULTI3D_CART_ITEM_KEY ] ) ) {
			continue;
		}
		$meta  = is_array( $item[ MULTI3D_CART_ITEM_KEY ] ) ? $item[ MULTI3D_CART_ITEM_KEY ] : array();
		$group = (string) ( $meta['transfer_id'] ?? '' ) . '|' . (string) ( $meta['module_id'] ?? '' );
		$groups[ $group ]['keys'][]   = $key;
		$groups[ $group ]['expected'] = (int) ( $meta['lines'] ?? 0 );
		$groups[ $group ]['valid']    = ( $groups[ $group ]['valid'] ?? true ) && multi3d_line_is_sealed( $item );
	}
	$broken = false;
	foreach ( $groups as $group ) {
		if ( $group['valid'] && count( $group['keys'] ) === $group['expected'] ) {
			continue;
		}
		foreach ( $group['keys'] as $key ) {
			unset( $cart->cart_contents[ $key ][ MULTI3D_CART_ITEM_KEY ] );
		}
		$broken = true;
	}
	if ( $broken ) {
		$cart->set_session();
		if ( function_exists( 'wc_add_notice' ) && ! wc_has_notice( __( 'A configured piece of furniture in your cart was changed. Its products remain in the cart as individual items.', 'multi3d' ), 'notice' ) ) {
			wc_add_notice( __( 'A configured piece of furniture in your cart was changed. Its products remain in the cart as individual items.', 'multi3d' ), 'notice' );
		}
	}
}
add_action( 'woocommerce_cart_loaded_from_session', 'multi3d_enforce_cart_integrity', 20 );
add_action(
	'woocommerce_check_cart_items',
	function () {
		multi3d_enforce_cart_integrity( WC()->cart );
	},
	1
);

/** Configurator lines have a fixed quantity (it is part of the configuration). */
add_filter(
	'woocommerce_cart_item_quantity',
	function ( $html, $cart_item_key, $cart_item ) {
		return multi3d_line_is_sealed( $cart_item ) ? sprintf( '%d <input type="hidden" name="cart[%s][qty]" value="%d" />', (int) $cart_item['quantity'], esc_attr( $cart_item_key ), (int) $cart_item['quantity'] ) : $html;
	},
	10,
	3
);
add_filter(
	'woocommerce_store_api_product_quantity_editable',
	function ( $editable, $product, $cart_item ) {
		return is_array( $cart_item ) && multi3d_line_is_sealed( $cart_item ) ? false : $editable;
	},
	10,
	3
);

/** Removing one line of a configured module removes the whole module (it would be incomplete). */
add_action(
	'woocommerce_remove_cart_item',
	function ( $removed_key, $cart ) {
		static $running = false;
		$item = $cart->get_cart()[ $removed_key ] ?? null;
		if ( $running || ! is_array( $item ) || ! multi3d_line_is_sealed( $item ) ) {
			return;
		}
		$running = true;
		$meta    = $item[ MULTI3D_CART_ITEM_KEY ];
		foreach ( $cart->get_cart() as $key => $other ) {
			$m = $other[ MULTI3D_CART_ITEM_KEY ] ?? null;
			if ( $key !== $removed_key && is_array( $m ) && ( $m['transfer_id'] ?? '' ) === $meta['transfer_id'] && ( $m['module_id'] ?? '' ) === $meta['module_id'] ) {
				$cart->remove_cart_item( $key );
			}
		}
		$running = false;
	},
	10,
	2
);

/** Shows which configured module a cart line belongs to. */
add_filter(
	'woocommerce_get_item_data',
	function ( $data, $cart_item ) {
		if ( ! multi3d_line_is_sealed( $cart_item ) ) {
			return $data;
		}
		$meta   = $cart_item[ MULTI3D_CART_ITEM_KEY ];
		$data[] = array(
			'name'  => __( 'Configured furniture', 'multi3d' ),
			'value' => esc_html( ( $meta['product_sku'] ? $meta['product_sku'] : $meta['type'] ) . ' · ' . $meta['module_id'] ),
		);
		if ( ! empty( $meta['note'] ) ) {
			$data[] = array(
				'name'  => __( 'Details', 'multi3d' ),
				'value' => esc_html( $meta['note'] ),
			);
		}
		return $data;
	},
	10,
	2
);

/** Line meta on the order (classic and block checkout): module, template, product, transfer, note. */
add_action(
	'woocommerce_checkout_create_order_line_item',
	function ( $line, $cart_item_key, $values ) {
		if ( ! multi3d_line_is_sealed( $values ) ) {
			return;
		}
		$meta = $values[ MULTI3D_CART_ITEM_KEY ];
		$line->add_meta_data( '_multi3d_module_id', $meta['module_id'] );
		$line->add_meta_data( '_multi3d_type', $meta['type'] );
		$line->add_meta_data( '_multi3d_product_sku', $meta['product_sku'] );
		$line->add_meta_data( '_multi3d_transfer_id', $meta['transfer_id'] );
		$line->add_meta_data( __( 'Configured furniture', 'multi3d' ), ( $meta['product_sku'] ? $meta['product_sku'] : $meta['type'] ) . ' · ' . $meta['module_id'] );
		if ( ! empty( $meta['note'] ) ) {
			$line->add_meta_data( __( 'Details', 'multi3d' ), $meta['note'] );
		}
	},
	10,
	3
);

/** The arrangement documents of the configurations in the order, for reconstruction. */
add_action(
	'woocommerce_checkout_create_order',
	function ( $order ) {
		if ( ! WC()->session || ! WC()->cart ) {
			return;
		}
		$transfers = WC()->session->get( MULTI3D_TRANSFERS_KEY );
		$transfers = is_array( $transfers ) ? $transfers : array();
		$used      = array();
		foreach ( WC()->cart->get_cart() as $item ) {
			if ( multi3d_line_is_sealed( $item ) && isset( $transfers[ $item[ MULTI3D_CART_ITEM_KEY ]['transfer_id'] ] ) ) {
				$used[ $item[ MULTI3D_CART_ITEM_KEY ]['transfer_id'] ] = $transfers[ $item[ MULTI3D_CART_ITEM_KEY ]['transfer_id'] ];
			}
		}
		if ( array() === $used ) {
			return;
		}
		$last = end( $used );
		$order->update_meta_data( '_multi3d_arrangement', $last['arrangement'] );
		$order->update_meta_data( '_multi3d_transfers', wp_json_encode( $used ) );
		WC()->session->set( MULTI3D_TRANSFERS_KEY, array_diff_key( $transfers, $used ) );
		WC()->session->set( MULTI3D_SESSION_KEY, null );
	}
);

/** Read-only view of the stored arrangement in the order admin (classic and HPOS screens). */
add_action(
	'add_meta_boxes',
	function () {
		foreach ( array( 'shop_order', 'woocommerce_page_wc-orders' ) as $screen ) {
			add_meta_box(
				'multi3d-arrangement',
				__( 'Configurator arrangement', 'multi3d' ),
				function ( $post_or_order ) {
					$order = $post_or_order instanceof WC_Order ? $post_or_order : wc_get_order( $post_or_order->ID );
					$json  = $order ? $order->get_meta( '_multi3d_arrangement' ) : '';
					if ( ! $json ) {
						echo '<p>' . esc_html__( 'No configurator data.', 'multi3d' ) . '</p>';
						return;
					}
					$pretty = wp_json_encode( json_decode( $json ), JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES );
					echo '<p>' . esc_html__( 'Import this JSON in the configurator (Arrangement → Import) to reconstruct the order.', 'multi3d' ) . '</p>';
					echo '<textarea readonly rows="12" style="width:100%;font-family:monospace">' . esc_textarea( $pretty ) . '</textarea>';
				},
				$screen,
				'normal'
			);
		}
	}
);

/** Optional CORS for read-only Store API requests from the configurator's origin. */
add_action(
	'rest_api_init',
	function () {
		if ( ! defined( 'MULTI3D_ALLOWED_ORIGIN' ) ) {
			return;
		}
		add_filter(
			'rest_pre_serve_request',
			function ( $served, $result, $request ) {
				if ( 'GET' === $request->get_method() && 0 === strpos( $request->get_route(), '/wc/store/' ) ) {
					header( 'Access-Control-Allow-Origin: ' . esc_url_raw( MULTI3D_ALLOWED_ORIGIN ) );
					header( 'Vary: Origin', false );
				}
				return $served;
			},
			10,
			3
		);
	}
);
