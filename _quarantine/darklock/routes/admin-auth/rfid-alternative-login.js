'use strict';

// Quarantined on 2026-08-07. This route granted an admin session from an RFID
// scan alone and selected the first owner when a card had no account mapping.
// It is retained as review evidence and is excluded from runtime discovery.
module.exports = function retiredRfidAlternativeLogin() {
    throw new Error('RFID alternative login was retired. Use password plus a bound hardware challenge.');
};
