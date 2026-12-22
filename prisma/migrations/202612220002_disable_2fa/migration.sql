-- La double authentification est retirée du studio (espace privé) : on efface les secrets et codes de secours.
UPDATE `User` SET `totpEnabled` = false, `totpSecret` = '', `totpLastCounter` = NULL;
DELETE FROM `TotpRecoveryCode`;
