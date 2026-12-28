/**
 * Generated from the escrow contract wasm spec. Do not edit by hand.
 * wasm-sha256: 6d0c8aa87ba4e39679fb7411ed373f948d4226f6b5475c8760d3a7f4a0ad1747
 * Regenerate with `npm run contracts:bindings`.
 */

export const WASM_SHA256 = "6d0c8aa87ba4e39679fb7411ed373f948d4226f6b5475c8760d3a7f4a0ad1747";

export const CONTRACT_FUNCTIONS = [
  {
    "name": "release",
    "inputs": [
      {
        "name": "booking_id",
        "type": {
          "udt": "BookingId"
        }
      }
    ],
    "outputs": [
      {
        "result": {
          "ok": "void",
          "error": "error"
        }
      }
    ]
  },
  {
    "name": "get_admin",
    "inputs": [],
    "outputs": [
      {
        "result": {
          "ok": "address",
          "error": "error"
        }
      }
    ]
  },
  {
    "name": "is_paused",
    "inputs": [],
    "outputs": [
      "bool"
    ]
  },
  {
    "name": "initialize",
    "inputs": [
      {
        "name": "admin",
        "type": "address"
      }
    ],
    "outputs": [
      {
        "result": {
          "ok": "void",
          "error": "error"
        }
      }
    ]
  },
  {
    "name": "reschedule",
    "inputs": [
      {
        "name": "booking_id",
        "type": {
          "udt": "BookingId"
        }
      },
      {
        "name": "new_cancel_deadline",
        "type": "u64"
      },
      {
        "name": "new_appointment_at",
        "type": "u64"
      }
    ],
    "outputs": [
      {
        "result": {
          "ok": "void",
          "error": "error"
        }
      }
    ]
  },
  {
    "name": "set_paused",
    "inputs": [
      {
        "name": "paused",
        "type": "bool"
      }
    ],
    "outputs": [
      {
        "result": {
          "ok": "void",
          "error": "error"
        }
      }
    ]
  },
  {
    "name": "get_booking",
    "inputs": [
      {
        "name": "booking_id",
        "type": {
          "udt": "BookingId"
        }
      }
    ],
    "outputs": [
      {
        "result": {
          "ok": {
            "udt": "Booking"
          },
          "error": "error"
        }
      }
    ]
  },
  {
    "name": "accept_admin",
    "inputs": [],
    "outputs": [
      {
        "result": {
          "ok": "void",
          "error": "error"
        }
      }
    ]
  },
  {
    "name": "get_bookings",
    "inputs": [
      {
        "name": "ids",
        "type": {
          "vec": {
            "udt": "BookingId"
          }
        }
      }
    ],
    "outputs": [
      {
        "result": {
          "ok": {
            "vec": {
              "option": {
                "udt": "Booking"
              }
            }
          },
          "error": "error"
        }
      }
    ]
  },
  {
    "name": "open_dispute",
    "inputs": [
      {
        "name": "booking_id",
        "type": {
          "udt": "BookingId"
        }
      },
      {
        "name": "opener",
        "type": "address"
      }
    ],
    "outputs": [
      {
        "result": {
          "ok": "void",
          "error": "error"
        }
      }
    ]
  },
  {
    "name": "claim_no_show",
    "inputs": [
      {
        "name": "booking_id",
        "type": {
          "udt": "BookingId"
        }
      }
    ],
    "outputs": [
      {
        "result": {
          "ok": "void",
          "error": "error"
        }
      }
    ]
  },
  {
    "name": "propose_admin",
    "inputs": [
      {
        "name": "new_admin",
        "type": "address"
      }
    ],
    "outputs": [
      {
        "result": {
          "ok": "void",
          "error": "error"
        }
      }
    ]
  },
  {
    "name": "create_booking",
    "inputs": [
      {
        "name": "booking_id",
        "type": {
          "udt": "BookingId"
        }
      },
      {
        "name": "professional",
        "type": "address"
      },
      {
        "name": "client",
        "type": "address"
      },
      {
        "name": "payer",
        "type": "address"
      },
      {
        "name": "token",
        "type": "address"
      },
      {
        "name": "amount",
        "type": "i128"
      },
      {
        "name": "cancel_deadline",
        "type": "u64"
      }
    ],
    "outputs": [
      {
        "result": {
          "ok": "void",
          "error": "error"
        }
      }
    ]
  },
  {
    "name": "create_bookings",
    "inputs": [
      {
        "name": "client",
        "type": "address"
      },
      {
        "name": "items",
        "type": {
          "vec": {
            "udt": "BookingItem"
          }
        }
      }
    ],
    "outputs": [
      {
        "result": {
          "ok": "void",
          "error": "error"
        }
      }
    ]
  },
  {
    "name": "resolve_dispute",
    "inputs": [
      {
        "name": "booking_id",
        "type": {
          "udt": "BookingId"
        }
      },
      {
        "name": "to_client",
        "type": "i128"
      },
      {
        "name": "to_professional",
        "type": "i128"
      }
    ],
    "outputs": [
      {
        "result": {
          "ok": "void",
          "error": "error"
        }
      }
    ]
  },
  {
    "name": "cancel_by_client",
    "inputs": [
      {
        "name": "booking_id",
        "type": {
          "udt": "BookingId"
        }
      }
    ],
    "outputs": [
      {
        "result": {
          "ok": "void",
          "error": "error"
        }
      }
    ]
  },
  {
    "name": "withdraw_dispute",
    "inputs": [
      {
        "name": "booking_id",
        "type": {
          "udt": "BookingId"
        }
      }
    ],
    "outputs": [
      {
        "result": {
          "ok": "void",
          "error": "error"
        }
      }
    ]
  },
  {
    "name": "get_pending_admin",
    "inputs": [],
    "outputs": [
      {
        "option": "address"
      }
    ]
  },
  {
    "name": "extend_booking_ttl",
    "inputs": [
      {
        "name": "booking_id",
        "type": {
          "udt": "BookingId"
        }
      }
    ],
    "outputs": [
      {
        "result": {
          "ok": "void",
          "error": "error"
        }
      }
    ]
  },
  {
    "name": "extend_instance_ttl",
    "inputs": [],
    "outputs": []
  },
  {
    "name": "cancel_admin_proposal",
    "inputs": [],
    "outputs": [
      {
        "result": {
          "ok": "void",
          "error": "error"
        }
      }
    ]
  },
  {
    "name": "cancel_by_professional",
    "inputs": [
      {
        "name": "booking_id",
        "type": {
          "udt": "BookingId"
        }
      }
    ],
    "outputs": [
      {
        "result": {
          "ok": "void",
          "error": "error"
        }
      }
    ]
  }
] as const;

export const CONTRACT_STRUCTS = [
  {
    "name": "Booking",
    "fields": [
      {
        "name": "amount",
        "type": "i128"
      },
      {
        "name": "appointment_at",
        "type": "u64"
      },
      {
        "name": "cancel_deadline",
        "type": "u64"
      },
      {
        "name": "client",
        "type": "address"
      },
      {
        "name": "dispute_opener",
        "type": {
          "option": "address"
        }
      },
      {
        "name": "disputed_at",
        "type": {
          "option": "u64"
        }
      },
      {
        "name": "payer",
        "type": "address"
      },
      {
        "name": "professional",
        "type": "address"
      },
      {
        "name": "refund_to",
        "type": "address"
      },
      {
        "name": "reschedule_count",
        "type": "u32"
      },
      {
        "name": "state",
        "type": {
          "udt": "BookingState"
        }
      },
      {
        "name": "token",
        "type": "address"
      }
    ]
  },
  {
    "name": "BookingItem",
    "fields": [
      {
        "name": "amount",
        "type": "i128"
      },
      {
        "name": "booking_id",
        "type": {
          "udt": "BookingId"
        }
      },
      {
        "name": "cancel_deadline",
        "type": "u64"
      },
      {
        "name": "professional",
        "type": "address"
      },
      {
        "name": "token",
        "type": "address"
      }
    ]
  }
] as const;

export const CONTRACT_ENUMS = [
  {
    "name": "BookingState",
    "cases": [
      {
        "name": "Locked",
        "value": 0
      },
      {
        "name": "Released",
        "value": 1
      },
      {
        "name": "Refunded",
        "value": 2
      },
      {
        "name": "Disputed",
        "value": 3
      }
    ]
  }
] as const;

export const CONTRACT_UNIONS = [
  {
    "name": "DataKey"
  }
] as const;

export const CONTRACT_ERRORS = [
  {
    "name": "AlreadyInitialized",
    "value": 1
  },
  {
    "name": "NotInitialized",
    "value": 2
  },
  {
    "name": "BookingExists",
    "value": 3
  },
  {
    "name": "BookingNotFound",
    "value": 4
  },
  {
    "name": "InvalidAmount",
    "value": 5
  },
  {
    "name": "InvalidState",
    "value": 6
  },
  {
    "name": "InvalidDeadline",
    "value": 7
  },
  {
    "name": "InvalidParties",
    "value": 8
  },
  {
    "name": "TooEarly",
    "value": 9
  },
  {
    "name": "InvalidDisputeOpener",
    "value": 16
  },
  {
    "name": "InvalidResolutionAmounts",
    "value": 17
  },
  {
    "name": "DeadlinePassed",
    "value": 18
  },
  {
    "name": "RescheduleLimitReached",
    "value": 19
  },
  {
    "name": "BatchTooLarge",
    "value": 103
  },
  {
    "name": "DuplicateBookingId",
    "value": 20
  },
  {
    "name": "EmptyBookingList",
    "value": 21
  },
  {
    "name": "NoPendingAdmin",
    "value": 100
  },
  {
    "name": "InvalidAdmin",
    "value": 101
  },
  {
    "name": "Paused",
    "value": 102
  }
] as const;

export const CONTRACT_EVENTS = [
  {
    "name": "Locked",
    "topic": "locked",
    "prefixTopics": [
      "locked",
      "v1"
    ],
    "params": [
      {
        "name": "booking_id",
        "type": {
          "udt": "BookingId"
        },
        "location": "topic_list"
      },
      {
        "name": "amount",
        "type": "i128",
        "location": "data"
      },
      {
        "name": "state",
        "type": {
          "udt": "BookingState"
        },
        "location": "data"
      },
      {
        "name": "client",
        "type": "address",
        "location": "data"
      },
      {
        "name": "payer",
        "type": "address",
        "location": "data"
      },
      {
        "name": "professional",
        "type": "address",
        "location": "data"
      },
      {
        "name": "token",
        "type": "address",
        "location": "data"
      },
      {
        "name": "timestamp",
        "type": "u64",
        "location": "data"
      }
    ],
    "dataFormat": "map"
  },
  {
    "name": "Refunded",
    "topic": "refunded",
    "prefixTopics": [
      "refunded",
      "v1"
    ],
    "params": [
      {
        "name": "booking_id",
        "type": {
          "udt": "BookingId"
        },
        "location": "topic_list"
      },
      {
        "name": "amount",
        "type": "i128",
        "location": "data"
      },
      {
        "name": "state",
        "type": {
          "udt": "BookingState"
        },
        "location": "data"
      },
      {
        "name": "client",
        "type": "address",
        "location": "data"
      },
      {
        "name": "professional",
        "type": "address",
        "location": "data"
      },
      {
        "name": "token",
        "type": "address",
        "location": "data"
      },
      {
        "name": "timestamp",
        "type": "u64",
        "location": "data"
      }
    ],
    "dataFormat": "map"
  },
  {
    "name": "Released",
    "topic": "released",
    "prefixTopics": [
      "released",
      "v1"
    ],
    "params": [
      {
        "name": "booking_id",
        "type": {
          "udt": "BookingId"
        },
        "location": "topic_list"
      },
      {
        "name": "amount",
        "type": "i128",
        "location": "data"
      },
      {
        "name": "state",
        "type": {
          "udt": "BookingState"
        },
        "location": "data"
      },
      {
        "name": "client",
        "type": "address",
        "location": "data"
      },
      {
        "name": "professional",
        "type": "address",
        "location": "data"
      },
      {
        "name": "token",
        "type": "address",
        "location": "data"
      },
      {
        "name": "timestamp",
        "type": "u64",
        "location": "data"
      }
    ],
    "dataFormat": "map"
  },
  {
    "name": "Cancelled",
    "topic": "cancelled",
    "prefixTopics": [
      "cancelled",
      "v1"
    ],
    "params": [
      {
        "name": "booking_id",
        "type": {
          "udt": "BookingId"
        },
        "location": "topic_list"
      },
      {
        "name": "amount",
        "type": "i128",
        "location": "data"
      },
      {
        "name": "state",
        "type": {
          "udt": "BookingState"
        },
        "location": "data"
      },
      {
        "name": "client",
        "type": "address",
        "location": "data"
      },
      {
        "name": "professional",
        "type": "address",
        "location": "data"
      },
      {
        "name": "token",
        "type": "address",
        "location": "data"
      },
      {
        "name": "timestamp",
        "type": "u64",
        "location": "data"
      }
    ],
    "dataFormat": "map"
  },
  {
    "name": "Forfeited",
    "topic": "forfeited",
    "prefixTopics": [
      "forfeited",
      "v1"
    ],
    "params": [
      {
        "name": "booking_id",
        "type": {
          "udt": "BookingId"
        },
        "location": "topic_list"
      },
      {
        "name": "amount",
        "type": "i128",
        "location": "data"
      },
      {
        "name": "state",
        "type": {
          "udt": "BookingState"
        },
        "location": "data"
      },
      {
        "name": "client",
        "type": "address",
        "location": "data"
      },
      {
        "name": "professional",
        "type": "address",
        "location": "data"
      },
      {
        "name": "token",
        "type": "address",
        "location": "data"
      },
      {
        "name": "timestamp",
        "type": "u64",
        "location": "data"
      }
    ],
    "dataFormat": "map"
  },
  {
    "name": "Rescheduled",
    "topic": "rescheduled",
    "prefixTopics": [
      "rescheduled"
    ],
    "params": [
      {
        "name": "booking_id",
        "type": {
          "udt": "BookingId"
        },
        "location": "topic_list"
      },
      {
        "name": "old_cancel_deadline",
        "type": "u64",
        "location": "data"
      },
      {
        "name": "new_cancel_deadline",
        "type": "u64",
        "location": "data"
      },
      {
        "name": "old_appointment_at",
        "type": "u64",
        "location": "data"
      },
      {
        "name": "new_appointment_at",
        "type": "u64",
        "location": "data"
      }
    ],
    "dataFormat": "map"
  },
  {
    "name": "PauseChanged",
    "topic": "pause_changed",
    "prefixTopics": [
      "pause_changed"
    ],
    "params": [
      {
        "name": "admin",
        "type": "address",
        "location": "topic_list"
      },
      {
        "name": "paused",
        "type": "bool",
        "location": "data"
      }
    ],
    "dataFormat": "map"
  },
  {
    "name": "AdminAccepted",
    "topic": "admin_accepted",
    "prefixTopics": [
      "admin_accepted"
    ],
    "params": [
      {
        "name": "old_admin",
        "type": "address",
        "location": "topic_list"
      },
      {
        "name": "new_admin",
        "type": "address",
        "location": "data"
      }
    ],
    "dataFormat": "map"
  },
  {
    "name": "AdminProposed",
    "topic": "admin_proposed",
    "prefixTopics": [
      "admin_proposed"
    ],
    "params": [
      {
        "name": "admin",
        "type": "address",
        "location": "topic_list"
      },
      {
        "name": "new_admin",
        "type": "address",
        "location": "data"
      }
    ],
    "dataFormat": "map"
  },
  {
    "name": "DisputeOpened",
    "topic": "dispute_opened",
    "prefixTopics": [
      "dispute_opened"
    ],
    "params": [
      {
        "name": "booking_id",
        "type": {
          "udt": "BookingId"
        },
        "location": "topic_list"
      },
      {
        "name": "amount",
        "type": "i128",
        "location": "data"
      }
    ],
    "dataFormat": "single_value"
  },
  {
    "name": "AdminCancelled",
    "topic": "admin_cancelled",
    "prefixTopics": [
      "admin_cancelled"
    ],
    "params": [
      {
        "name": "admin",
        "type": "address",
        "location": "topic_list"
      },
      {
        "name": "proposed_admin",
        "type": "address",
        "location": "data"
      }
    ],
    "dataFormat": "map"
  },
  {
    "name": "DisputeResolved",
    "topic": "dispute_resolved",
    "prefixTopics": [
      "dispute_resolved"
    ],
    "params": [
      {
        "name": "booking_id",
        "type": {
          "udt": "BookingId"
        },
        "location": "topic_list"
      },
      {
        "name": "to_professional",
        "type": "i128",
        "location": "data"
      }
    ],
    "dataFormat": "single_value"
  },
  {
    "name": "DisputeWithdrawn",
    "topic": "dispute_withdrawn",
    "prefixTopics": [
      "dispute_withdrawn"
    ],
    "params": [
      {
        "name": "booking_id",
        "type": {
          "udt": "BookingId"
        },
        "location": "topic_list"
      },
      {
        "name": "amount",
        "type": "i128",
        "location": "data"
      }
    ],
    "dataFormat": "single_value"
  }
] as const;

export const CONTRACT_ERROR_NAMES = [
  "AlreadyInitialized",
  "NotInitialized",
  "BookingExists",
  "BookingNotFound",
  "InvalidAmount",
  "InvalidState",
  "InvalidDeadline",
  "InvalidParties",
  "TooEarly",
  "InvalidDisputeOpener",
  "InvalidResolutionAmounts",
  "DeadlinePassed",
  "RescheduleLimitReached",
  "BatchTooLarge",
  "DuplicateBookingId",
  "EmptyBookingList",
  "NoPendingAdmin",
  "InvalidAdmin",
  "Paused"
] as const;

export const CONTRACT_EVENT_TOPICS = [
  "locked",
  "refunded",
  "released",
  "cancelled",
  "forfeited",
  "rescheduled",
  "pause_changed",
  "admin_accepted",
  "admin_proposed",
  "dispute_opened",
  "admin_cancelled",
  "dispute_resolved",
  "dispute_withdrawn"
] as const;
