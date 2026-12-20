# QuotaBar

QuotaBar shows current quota limits and reconstructs usage history from local activity.

## Language

**Quota refresh**

A check of current usage with the providers that are eligible to respond. Several requests for a refresh can share the same check.

**Usage snapshot**

One provider's quota windows, account information and status at a point in time.

**Stale snapshot**

A **usage snapshot** that retains an earlier measurement after a failed **quota refresh** or a restart. Its measurement time can be earlier than the last check.

**Ingestion pass**

A scan of local activity that updates portable usage history. A pass can discover activity that occurred before the latest **quota refresh**.

**Staged import**

A validated archive prepared for application on restart. The current history remains in use until the import takes effect.
