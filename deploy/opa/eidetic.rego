# Open Policy Agent bundle for ei·det·ic™.
# The embedded TypeScript decider in packages/policy is what CI runs.
# Load this file into OPA and set OPA_URL when you want the external engine.
# Do not put images, templates, or embeddings in input.
# Keycloak is the recommended production IdP. Verify the access token
# against the realm JWKS before mapping realm roles to ei·det·ic™ roles.

package eidetic.authorize

default allow := false

deny contains "MIL_NOT_ENABLED" if {
  input.edition == "mil"
  input.milEnabled == false
}

# Shipped MIL workflows only. Anything else published as edition "mil" is refused
# before a match. Surveillance words are still refused by the scope list below.
mil_purposes := {"personnel_identity_check", "personnel_record_reconciliation"}

deny contains "MIL_NOT_IMPLEMENTED" if {
  input.edition == "mil"
  input.milEnabled == true
  input.purpose != null
  input.purpose.edition == "mil"
  not input.purpose.code in mil_purposes
}

deny contains "PURPOSE_UNKNOWN" if {
  input.purpose == null
}

# Same list and fields as OUT_OF_SCOPE_PATTERN in packages/contracts (a test keeps them equal): the purpose code,
# its title and the dataset id, case-insensitive.
out_of_scope := ["social", "scrape", "osint", "mass", "surveil", "stalk", "clearance", "military", "weapon", "plate", "alpr", "camera_net", "watchlist", "police", "law_enforcement", "law enforcement", "army", "targeting", "defense", "defence", "border"]

deny contains "FORBIDDEN" if {
  input.purpose != null
  some needle in out_of_scope
  some field in [input.purpose.code, object.get(input.purpose, "title", ""), object.get(input, "datasetId", "")]
  contains(lower(field), needle)
}

# The API also sends scopeText: the same fields decomposed, without accents and with look-alike letters folded to Latin, which Rego
# cannot do itself. Checked as well, so "pоlice" with a Cyrillic о is refused here as it is by the embedded decider.
deny contains "FORBIDDEN" if {
  input.purpose != null
  some needle in out_of_scope
  some field in object.get(input, "scopeText", [])
  contains(lower(field), needle)
}

deny contains "PURPOSE_INACTIVE" if {
  input.purpose != null
  input.purpose.active == false
}

deny contains "EDITION_MISMATCH" if {
  input.purpose != null
  input.purpose.edition != input.edition
}

deny contains "ROLE_NOT_PERMITTED" if {
  input.purpose != null
  not input.actor.role in input.purpose.allowedRoles
}

deny contains "LEGAL_BASIS_REJECTED" if {
  input.purpose != null
  not input.legalBasis in input.purpose.legalBases
}

deny contains "DATASET_OUT_OF_SCOPE" if {
  input.purpose != null
  not input.datasetId in input.purpose.datasetIds
}

deny contains "SUBJECT_NOT_ENROLLED" if {
  input.consent.state == "not_enrolled"
}

deny contains "CONSENT_WITHDRAWN" if {
  input.consent.state == "withdrawn"
}

deny contains "CONSENT_EXPIRED" if {
  input.consent.state == "expired"
}

deny contains "CONSENT_REQUIRED" if {
  input.consent.state == "missing"
}

# Consent, when the search names a subject, has to be one of the states the API sends. Anything else (a state this
# bundle does not know, or none at all) is refused, never treated as granted.
consent_states := {"granted", "not_enrolled", "withdrawn", "expired", "missing"}

deny contains "CONSENT_REQUIRED" if {
  input.consent != null
  not object.get(input.consent, "state", "") in consent_states
}

# The refusal the API records: the first deny in the same order the embedded TypeScript decider checks them.
deny_order := [
  "MIL_NOT_ENABLED", "MIL_NOT_IMPLEMENTED", "PURPOSE_UNKNOWN", "FORBIDDEN", "PURPOSE_INACTIVE", "EDITION_MISMATCH",
  "ROLE_NOT_PERMITTED", "LEGAL_BASIS_REJECTED", "DATASET_OUT_OF_SCOPE", "SUBJECT_NOT_ENROLLED", "CONSENT_WITHDRAWN",
  "CONSENT_EXPIRED", "CONSENT_REQUIRED",
]

code := [c | some c in deny_order; c in deny][0]

allow if {
  count(deny) == 0
  input.edition != "mil"
  input.purpose != null
  input.purpose.active == true
  input.purpose.edition == input.edition
}

allow if {
  count(deny) == 0
  input.edition == "mil"
  input.milEnabled == true
  input.purpose != null
  input.purpose.active == true
  input.purpose.edition == "mil"
  input.purpose.code in mil_purposes
}
