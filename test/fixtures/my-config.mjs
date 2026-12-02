// Made-up settings for the tests only. None of these addresses belongs to anyone: each was derived
// from a text label, so nobody holds a key for it. `npm test` loads this file in place of
// private/my-config.mjs (see ../use-test-config.mjs). The scripts themselves never read it.

export const HARMONY_ADDRESS = 'one1jty02l03kgsv4e8mgttkjp67305d6xvw4v5ef3';
export const EXPECTED_ETH_ADDRESS = '0x92c8f57df1b220cae4fb42d769075e8be8dd198e';
export const DERIVATION_PATH = "44'/1023'/0'/0/0";

export const VAULTS = {
  '0x8965fb106668F90f55d2A6e753aC2FFe35B57933': 'Alpha',
  '0xb2a660E4c86ab1724B80d56641b99A839419C41B': 'Beta',
  '0x48EBEB752ec992Ab3CcF8E2AFae4e115fBbFa0CC': 'Gamma',
};

export const TRANSFER_RECIPIENT = null;
export const TEST_VAULT = '0x8965fb106668F90f55d2A6e753aC2FFe35B57933';

// How the Ledger shows EXPECTED_ETH_ADDRESS as a call argument, written out by hand.
export const EXPECTED_ADDRESS_SCREEN = '00:92C8F57D:F1B220CAE4FB42D7:69075E8BE8DD198E';
