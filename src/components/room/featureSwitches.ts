/**
 * Product switches for features that are built and tested but not offered to customers yet. Kept in
 * their own module so the tests can exercise a switched-off feature (vi.mock) without enabling it here.
 */

/** "Wygeneruj wizualizację 3D" is switched off for now; set to true to enable it again. */
export const AI_GENERATE_ENABLED = false;
