-- First issuance is used for acquisition. Existing keys remain unattributed.
ALTER TABLE apiKeys ADD COLUMN discoverySource TEXT
  CHECK (discoverySource IS NULL OR discoverySource IN
    ('search','assistant','github','directory','recommendation','social','other'));
