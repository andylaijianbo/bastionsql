# Field permission in first version

Field-level permission is part of the first version because SQL APIs are used by both people and systems, and different consumers may be allowed to see different response fields. The permission model must support combinations of consumer identity, role, department, system, and API policy. Deferring this would make early APIs harder to govern and risk incompatible redesign later.
