export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[];

export interface Database {
  public: {
    Tables: {
      stores: {
        Row: {
          id: string;
          name: string;
          address: string | null;
          phone: string | null;
          gstin: string | null;
          currency: string;
          business_day_cutoff_hour: number;
          created_at: string;
        };
        Insert: {
          id?: string;
          name?: string;
          address?: string | null;
          phone?: string | null;
          gstin?: string | null;
          currency?: string;
          business_day_cutoff_hour?: number;
          created_at?: string;
        };
        Update: {
          id?: string;
          name?: string;
          address?: string | null;
          phone?: string | null;
          gstin?: string | null;
          currency?: string;
          business_day_cutoff_hour?: number;
          created_at?: string;
        };
        Relationships: [];
      };
      terminals: {
        Row: {
          id: string;
          store_id: string;
          terminal_number: string;
          device_name: string | null;
          last_synced_at: string | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          store_id: string;
          terminal_number?: string;
          device_name?: string | null;
          last_synced_at?: string | null;
          created_at?: string;
        };
        Update: {
          id?: string;
          store_id?: string;
          terminal_number?: string;
          device_name?: string | null;
          last_synced_at?: string | null;
          created_at?: string;
        };
        Relationships: [];
      };
      profiles: {
        Row: {
          id: string;
          store_id: string | null;
          role: 'staff' | 'owner';
          full_name: string;
          cashier_code: string | null;
          is_active: boolean;
          deactivated_at: string | null;
          deactivated_by: string | null;
          pin_hash: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id: string;
          store_id?: string | null;
          role?: 'staff' | 'owner';
          full_name: string;
          cashier_code?: string | null;
          is_active?: boolean;
          deactivated_at?: string | null;
          deactivated_by?: string | null;
          pin_hash?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          store_id?: string | null;
          role?: 'staff' | 'owner';
          full_name?: string;
          cashier_code?: string | null;
          is_active?: boolean;
          deactivated_at?: string | null;
          deactivated_by?: string | null;
          pin_hash?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      staff_invitations: {
        Row: {
          id: string;
          email: string;
          store_id: string;
          full_name: string;
          cashier_code: string | null;
          role: 'staff';
          invited_by: string;
          expires_at: string;
          accepted_at: string | null;
          revoked_at: string | null;
          superseded_at: string | null;
          accepted_user_id: string | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          email: string;
          store_id: string;
          full_name: string;
          cashier_code?: string | null;
          role?: 'staff';
          invited_by: string;
          expires_at?: string;
          accepted_at?: string | null;
          revoked_at?: string | null;
          superseded_at?: string | null;
          accepted_user_id?: string | null;
          created_at?: string;
        };
        Update: {
          id?: string;
          email?: string;
          store_id?: string;
          full_name?: string;
          cashier_code?: string | null;
          role?: 'staff';
          invited_by?: string;
          expires_at?: string;
          accepted_at?: string | null;
          revoked_at?: string | null;
          superseded_at?: string | null;
          accepted_user_id?: string | null;
          created_at?: string;
        };
        Relationships: [];
      };
      staff_members: {
        Row: {
          id: string;
          full_name: string;
          email: string | null;
          phone: string | null;
          store_id: string;
          cashier_code: string;
          is_active: boolean;
          pin_hash: string | null;
          pin_updated_at: string | null;
          failed_pin_attempts: number;
          locked_until: string | null;
          last_login_at: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          full_name: string;
          email?: string | null;
          phone?: string | null;
          store_id: string;
          cashier_code: string;
          is_active?: boolean;
          pin_hash?: string | null;
          pin_updated_at?: string | null;
          failed_pin_attempts?: number;
          locked_until?: string | null;
          last_login_at?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          full_name?: string;
          email?: string | null;
          phone?: string | null;
          store_id?: string;
          cashier_code?: string;
          is_active?: boolean;
          pin_hash?: string | null;
          pin_updated_at?: string | null;
          failed_pin_attempts?: number;
          locked_until?: string | null;
          last_login_at?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      staff_sessions: {
        Row: {
          id: string;
          staff_member_id: string;
          store_id: string;
          token_hash: string;
          expires_at: string;
          revoked_at: string | null;
          revoked_reason: string | null;
          last_seen_at: string;
          ip_address: string | null;
          user_agent: string | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          staff_member_id: string;
          store_id: string;
          token_hash: string;
          expires_at: string;
          revoked_at?: string | null;
          revoked_reason?: string | null;
          last_seen_at?: string;
          ip_address?: string | null;
          user_agent?: string | null;
          created_at?: string;
        };
        Update: {
          id?: string;
          staff_member_id?: string;
          store_id?: string;
          token_hash?: string;
          expires_at?: string;
          revoked_at?: string | null;
          revoked_reason?: string | null;
          last_seen_at?: string;
          ip_address?: string | null;
          user_agent?: string | null;
          created_at?: string;
        };
        Relationships: [];
      };
      staff_auth_attempts: {
        Row: {
          id: string;
          identifier: string;
          attempted_at: string;
          succeeded: boolean;
        };
        Insert: {
          id?: string;
          identifier: string;
          attempted_at?: string;
          succeeded?: boolean;
        };
        Update: {
          id?: string;
          identifier?: string;
          attempted_at?: string;
          succeeded?: boolean;
        };
        Relationships: [];
      };
      staff_activity_events: {
        Row: {
          id: string;
          store_id: string;
          staff_member_id: string;
          staff_session_id: string;
          billing_session_id: string | null;
          terminal_id: string | null;
          event_type:
            | 'STAFF_LOGIN'
            | 'STAFF_LOGOUT'
            | 'BILLING_SESSION_STARTED'
            | 'BILLING_SESSION_STOPPED';
          reason: string | null;
          metadata: Json;
          created_at: string;
        };
        Insert: {
          id?: string;
          store_id: string;
          staff_member_id: string;
          staff_session_id: string;
          billing_session_id?: string | null;
          terminal_id?: string | null;
          event_type:
            | 'STAFF_LOGIN'
            | 'STAFF_LOGOUT'
            | 'BILLING_SESSION_STARTED'
            | 'BILLING_SESSION_STOPPED';
          reason?: string | null;
          metadata?: Json;
          created_at?: string;
        };
        Update: {
          id?: string;
          store_id?: string;
          staff_member_id?: string;
          staff_session_id?: string;
          billing_session_id?: string | null;
          terminal_id?: string | null;
          event_type?:
            | 'STAFF_LOGIN'
            | 'STAFF_LOGOUT'
            | 'BILLING_SESSION_STARTED'
            | 'BILLING_SESSION_STOPPED';
          reason?: string | null;
          metadata?: Json;
          created_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'staff_activity_events_store_id_fkey';
            columns: ['store_id'];
            isOneToOne: false;
            referencedRelation: 'stores';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'staff_activity_events_staff_member_id_fkey';
            columns: ['staff_member_id'];
            isOneToOne: false;
            referencedRelation: 'staff_members';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'staff_activity_events_staff_session_id_fkey';
            columns: ['staff_session_id'];
            isOneToOne: false;
            referencedRelation: 'staff_sessions';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'staff_activity_events_billing_session_id_fkey';
            columns: ['billing_session_id'];
            isOneToOne: false;
            referencedRelation: 'billing_sessions';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'staff_activity_events_terminal_id_fkey';
            columns: ['terminal_id'];
            isOneToOne: false;
            referencedRelation: 'terminals';
            referencedColumns: ['id'];
          },
        ];
      };
      shifts: {
        Row: {
          id: string;
          store_id: string;
          cashier_id: string;
          terminal_id: string;
          started_at: string;
          ended_at: string | null;
          opening_float_paise: number;
          created_at: string;
        };
        Insert: {
          id?: string;
          store_id: string;
          cashier_id: string;
          terminal_id: string;
          started_at?: string;
          ended_at?: string | null;
          opening_float_paise?: number;
          created_at?: string;
        };
        Update: {
          id?: string;
          store_id?: string;
          cashier_id?: string;
          terminal_id?: string;
          started_at?: string;
          ended_at?: string | null;
          opening_float_paise?: number;
          created_at?: string;
        };
        Relationships: [];
      };
      categories: {
        Row: {
          id: string;
          label: string;
          icon_name: string;
          sort_order: number;
          is_active: boolean;
          is_archived: boolean;
          created_at: string;
        };
        Insert: {
          id: string;
          label: string;
          icon_name: string;
          sort_order?: number;
          is_active?: boolean;
          is_archived?: boolean;
          created_at?: string;
        };
        Update: {
          id?: string;
          label?: string;
          icon_name?: string;
          sort_order?: number;
          is_active?: boolean;
          is_archived?: boolean;
          created_at?: string;
        };
        Relationships: [];
      };
      menu_items: {
        Row: {
          id: string;
          category_id: string;
          name: string;
          base_price_paise: number;
          interaction_type: string;
          is_available: boolean;
          is_archived: boolean;
          is_frequent: boolean;
          portion_grams: number;
          is_premium: boolean;
          description: string | null;
          updated_at: string;
          updated_by: string | null;
        };
        Insert: {
          id: string;
          category_id: string;
          name: string;
          base_price_paise: number;
          interaction_type?: string;
          is_available?: boolean;
          is_archived?: boolean;
          is_frequent?: boolean;
          portion_grams?: number;
          is_premium?: boolean;
          description?: string | null;
          updated_at?: string;
          updated_by?: string | null;
        };
        Update: {
          id?: string;
          category_id?: string;
          name?: string;
          base_price_paise?: number;
          interaction_type?: string;
          is_available?: boolean;
          is_archived?: boolean;
          is_frequent?: boolean;
          portion_grams?: number;
          is_premium?: boolean;
          description?: string | null;
          updated_at?: string;
          updated_by?: string | null;
        };
        Relationships: [];
      };
      menu_variants: {
        Row: {
          id: string;
          menu_item_id: string;
          label: string;
          price_paise: number;
          volume_ml: number | null;
          is_archived: boolean;
          created_at: string;
        };
        Insert: {
          id: string;
          menu_item_id: string;
          label: string;
          price_paise: number;
          volume_ml?: number | null;
          is_archived?: boolean;
          created_at?: string;
        };
        Update: {
          id?: string;
          menu_item_id?: string;
          label?: string;
          price_paise?: number;
          volume_ml?: number | null;
          is_archived?: boolean;
          created_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'menu_variants_menu_item_id_fkey';
            columns: ['menu_item_id'];
            isOneToOne: false;
            referencedRelation: 'menu_items';
            referencedColumns: ['id'];
          },
        ];
      };
      menu_addons: {
        Row: {
          id: string;
          label: string;
          price_paise: number;
          category_id: string | null;
          is_available: boolean;
          is_archived: boolean;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id: string;
          label: string;
          price_paise: number;
          category_id?: string | null;
          is_available?: boolean;
          is_archived?: boolean;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          label?: string;
          price_paise?: number;
          category_id?: string | null;
          is_available?: boolean;
          is_archived?: boolean;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      orders: {
        Row: {
          id: string;
          store_id: string;
          terminal_id: string;
          cashier_id: string | null;
          billing_session_id: string | null;
          staff_member_id: string | null;
          shift_id: string | null;
          token_terminal: string;
          token_seq: number;
          status: 'PROCESSING' | 'COMPLETED' | 'CANCELLED' | 'VOID';
          subtotal_paise: number;
          discount_paise: number;
          discount_type: string | null;
          discount_reason: string | null;
          discount_approved_by: string | null;
          tax_paise: number;
          cgst_paise: number;
          sgst_paise: number;
          total_paise: number;
          client_completed_at: string;
          server_received_at: string;
          business_date: string;
          cancelled_reason: string | null;
          cancelled_by: string | null;
          cancelled_at: string | null;
        };
        Insert: {
          id: string;
          store_id: string;
          terminal_id: string;
          cashier_id?: string | null;
          billing_session_id?: string | null;
          staff_member_id?: string | null;
          shift_id?: string | null;
          token_terminal: string;
          token_seq: number;
          status?: 'PROCESSING' | 'COMPLETED' | 'CANCELLED' | 'VOID';
          subtotal_paise: number;
          discount_paise?: number;
          discount_type?: string | null;
          discount_reason?: string | null;
          discount_approved_by?: string | null;
          tax_paise?: number;
          cgst_paise?: number;
          sgst_paise?: number;
          total_paise: number;
          client_completed_at: string;
          server_received_at?: string;
          business_date: string;
          cancelled_reason?: string | null;
          cancelled_by?: string | null;
          cancelled_at?: string | null;
        };
        Update: {
          id?: string;
          store_id?: string;
          terminal_id?: string;
          cashier_id?: string | null;
          billing_session_id?: string | null;
          staff_member_id?: string | null;
          shift_id?: string | null;
          token_terminal?: string;
          token_seq?: number;
          status?: 'PROCESSING' | 'COMPLETED' | 'CANCELLED' | 'VOID';
          subtotal_paise?: number;
          discount_paise?: number;
          discount_type?: string | null;
          discount_reason?: string | null;
          discount_approved_by?: string | null;
          tax_paise?: number;
          cgst_paise?: number;
          sgst_paise?: number;
          total_paise?: number;
          client_completed_at?: string;
          server_received_at?: string;
          business_date?: string;
          cancelled_reason?: string | null;
          cancelled_by?: string | null;
          cancelled_at?: string | null;
        };
        Relationships: [];
      };
      billing_sessions: {
        Row: {
          id: string;
          store_id: string;
          terminal_id: string;
          staff_member_id: string | null;
          started_at: string;
          stopped_at: string | null;
          started_by: string | null;
          stopped_by: string | null;
          stopped_by_staff_member_id: string | null;
          status: 'ACTIVE' | 'STOPPED';
          stop_reason: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          store_id: string;
          terminal_id: string;
          staff_member_id?: string | null;
          started_at?: string;
          stopped_at?: string | null;
          started_by?: string | null;
          stopped_by?: string | null;
          stopped_by_staff_member_id?: string | null;
          status?: 'ACTIVE' | 'STOPPED';
          stop_reason?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          store_id?: string;
          terminal_id?: string;
          staff_member_id?: string | null;
          started_at?: string;
          stopped_at?: string | null;
          started_by?: string | null;
          stopped_by?: string | null;
          stopped_by_staff_member_id?: string | null;
          status?: 'ACTIVE' | 'STOPPED';
          stop_reason?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      billing_session_events: {
        Row: {
          id: string;
          session_id: string;
          store_id: string;
          terminal_id: string;
          event_type: 'SESSION_STARTED' | 'SESSION_STOPPED';
          actor_id: string | null;
          staff_member_id: string | null;
          reason: string | null;
          metadata: Json;
          created_at: string;
        };
        Insert: {
          id?: string;
          session_id: string;
          store_id: string;
          terminal_id: string;
          event_type: 'SESSION_STARTED' | 'SESSION_STOPPED';
          actor_id?: string | null;
          staff_member_id?: string | null;
          reason?: string | null;
          metadata?: Json;
          created_at?: string;
        };
        Update: {
          id?: string;
          session_id?: string;
          store_id?: string;
          terminal_id?: string;
          event_type?: 'SESSION_STARTED' | 'SESSION_STOPPED';
          actor_id?: string | null;
          staff_member_id?: string | null;
          reason?: string | null;
          metadata?: Json;
          created_at?: string;
        };
        Relationships: [];
      };
      order_items: {
        Row: {
          id: string;
          order_id: string;
          menu_item_id: string | null;
          product_name: string;
          variant_label: string | null;
          addon_label: string | null;
          quantity: number;
          unit_price_paise: number;
          addon_price_paise: number;
          total_price_paise: number;
        };
        Insert: {
          id: string;
          order_id: string;
          menu_item_id?: string | null;
          product_name: string;
          variant_label?: string | null;
          addon_label?: string | null;
          quantity: number;
          unit_price_paise: number;
          addon_price_paise?: number;
          total_price_paise: number;
        };
        Update: {
          id?: string;
          order_id?: string;
          menu_item_id?: string | null;
          product_name?: string;
          variant_label?: string | null;
          addon_label?: string | null;
          quantity?: number;
          unit_price_paise?: number;
          addon_price_paise?: number;
          total_price_paise?: number;
        };
        Relationships: [];
      };
      payments: {
        Row: {
          id: string;
          order_id: string;
          method: 'cash' | 'upi' | 'card';
          amount_paise: number;
          upi_utr: string | null;
          created_at: string;
        };
        Insert: {
          id: string;
          order_id: string;
          method: 'cash' | 'upi' | 'card';
          amount_paise: number;
          upi_utr?: string | null;
          created_at?: string;
        };
        Update: {
          id?: string;
          order_id?: string;
          method?: 'cash' | 'upi' | 'card';
          amount_paise?: number;
          upi_utr?: string | null;
          created_at?: string;
        };
        Relationships: [];
      };
      payment_corrections: {
        Row: {
          id: string;
          payment_id: string;
          order_id: string;
          previous_method: 'cash' | 'upi' | 'card';
          new_method: 'cash' | 'upi' | 'card';
          amount_paise: number;
          reason: string;
          corrected_by: string;
          created_at: string;
        };
        Insert: {
          id?: string;
          payment_id: string;
          order_id: string;
          previous_method: 'cash' | 'upi' | 'card';
          new_method: 'cash' | 'upi' | 'card';
          amount_paise: number;
          reason: string;
          corrected_by: string;
          created_at?: string;
        };
        Update: {
          id?: string;
          payment_id?: string;
          order_id?: string;
          previous_method?: 'cash' | 'upi' | 'card';
          new_method?: 'cash' | 'upi' | 'card';
          amount_paise?: number;
          reason?: string;
          corrected_by?: string;
          created_at?: string;
        };
        Relationships: [];
      };
      delayed_offline_orders: {
        Row: {
          id: string;
          store_id: string;
          terminal_id: string;
          billing_session_id: string;
          cashier_id: string | null;
          staff_member_id: string | null;
          token_terminal: string;
          token_seq: number | null;
          subtotal_paise: number;
          discount_paise: number;
          discount_percent: number;
          discount_type: string | null;
          discount_reason: string | null;
          tax_paise: number;
          cgst_paise: number;
          sgst_paise: number;
          total_paise: number;
          items: Json;
          payments: Json;
          client_completed_at: string;
          client_timestamp_untrusted: boolean;
          business_date: string;
          server_received_date: string;
          claimed_business_date: string | null;
          claimed_business_date_valid: boolean;
          approved_business_date_choice: 'SERVER_RECEIVED_DATE' | 'CLAIMED_DATE' | null;
          approved_business_date: string | null;
          queue_reason_code: string;
          server_received_at: string;
          review_status: 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED';
          reviewed_by: string | null;
          reviewed_at: string | null;
          rejection_reason: string | null;
          approved_order_id: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id: string;
          store_id: string;
          terminal_id: string;
          billing_session_id: string;
          cashier_id?: string | null;
          staff_member_id?: string | null;
          token_terminal?: string;
          token_seq?: number | null;
          subtotal_paise: number;
          discount_paise?: number;
          discount_percent?: number;
          discount_type?: string | null;
          discount_reason?: string | null;
          tax_paise?: number;
          cgst_paise?: number;
          sgst_paise?: number;
          total_paise: number;
          items: Json;
          payments: Json;
          client_completed_at: string;
          client_timestamp_untrusted?: boolean;
          business_date: string;
          server_received_date: string;
          claimed_business_date?: string | null;
          claimed_business_date_valid?: boolean;
          approved_business_date_choice?: 'SERVER_RECEIVED_DATE' | 'CLAIMED_DATE' | null;
          approved_business_date?: string | null;
          queue_reason_code?: string;
          server_received_at?: string;
          review_status?: 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED';
          reviewed_by?: string | null;
          reviewed_at?: string | null;
          rejection_reason?: string | null;
          approved_order_id?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          store_id?: string;
          terminal_id?: string;
          billing_session_id?: string;
          cashier_id?: string | null;
          staff_member_id?: string | null;
          token_terminal?: string;
          token_seq?: number | null;
          subtotal_paise?: number;
          discount_paise?: number;
          discount_percent?: number;
          discount_type?: string | null;
          discount_reason?: string | null;
          tax_paise?: number;
          cgst_paise?: number;
          sgst_paise?: number;
          total_paise?: number;
          items?: Json;
          payments?: Json;
          client_completed_at?: string;
          client_timestamp_untrusted?: boolean;
          business_date?: string;
          server_received_date?: string;
          claimed_business_date?: string | null;
          claimed_business_date_valid?: boolean;
          approved_business_date_choice?: 'SERVER_RECEIVED_DATE' | 'CLAIMED_DATE' | null;
          approved_business_date?: string | null;
          queue_reason_code?: string;
          server_received_at?: string;
          review_status?: 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED';
          reviewed_by?: string | null;
          reviewed_at?: string | null;
          rejection_reason?: string | null;
          approved_order_id?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      delayed_offline_order_events: {
        Row: {
          id: string;
          delayed_order_id: string;
          store_id: string;
          terminal_id: string;
          billing_session_id: string;
          event_type: 'QUEUED_FOR_REVIEW' | 'APPROVED' | 'REJECTED';
          actor_id: string | null;
          staff_member_id: string | null;
          actor_role: 'staff' | 'owner';
          reason: string | null;
          metadata: Json;
          created_at: string;
        };
        Insert: {
          id?: string;
          delayed_order_id: string;
          store_id: string;
          terminal_id: string;
          billing_session_id: string;
          event_type: 'QUEUED_FOR_REVIEW' | 'APPROVED' | 'REJECTED';
          actor_id?: string | null;
          staff_member_id?: string | null;
          actor_role: 'staff' | 'owner';
          reason?: string | null;
          metadata?: Json;
          created_at?: string;
        };
        Update: {
          id?: string;
          delayed_order_id?: string;
          store_id?: string;
          terminal_id?: string;
          billing_session_id?: string;
          event_type?: 'QUEUED_FOR_REVIEW' | 'APPROVED' | 'REJECTED';
          actor_id?: string | null;
          staff_member_id?: string | null;
          actor_role?: 'staff' | 'owner';
          reason?: string | null;
          metadata?: Json;
          created_at?: string;
        };
        Relationships: [];
      };
      live_checkout_authorizations: {
        Row: {
          id: string;
          token_hash: string;
          order_id: string;
          store_id: string;
          terminal_id: string;
          billing_session_id: string;
          actor_type: 'supabase_user' | 'staff_pin';
          actor_user_id: string | null;
          actor_staff_member_id: string | null;
          resolved_staff_member_id: string | null;
          payload_hash: string;
          subtotal_paise: number;
          discount_paise: number;
          tax_paise: number;
          total_paise: number;
          normalized_payments: Json;
          issued_at: string;
          expires_at: string;
          consumed_at: string | null;
          consumed_order_id: string | null;
          revoked_at: string | null;
          revoked_reason: string | null;
        };
        Insert: {
          id?: string;
          token_hash: string;
          order_id: string;
          store_id: string;
          terminal_id: string;
          billing_session_id: string;
          actor_type: 'supabase_user' | 'staff_pin';
          actor_user_id?: string | null;
          actor_staff_member_id?: string | null;
          resolved_staff_member_id?: string | null;
          payload_hash: string;
          subtotal_paise: number;
          discount_paise?: number;
          tax_paise?: number;
          total_paise: number;
          normalized_payments: Json;
          issued_at: string;
          expires_at: string;
          consumed_at?: string | null;
          consumed_order_id?: string | null;
          revoked_at?: string | null;
          revoked_reason?: string | null;
        };
        Update: {
          id?: string;
          token_hash?: string;
          order_id?: string;
          store_id?: string;
          terminal_id?: string;
          billing_session_id?: string;
          actor_type?: 'supabase_user' | 'staff_pin';
          actor_user_id?: string | null;
          actor_staff_member_id?: string | null;
          resolved_staff_member_id?: string | null;
          payload_hash?: string;
          subtotal_paise?: number;
          discount_paise?: number;
          tax_paise?: number;
          total_paise?: number;
          normalized_payments?: Json;
          issued_at?: string;
          expires_at?: string;
          consumed_at?: string | null;
          consumed_order_id?: string | null;
          revoked_at?: string | null;
          revoked_reason?: string | null;
        };
        Relationships: [];
      };
      business_days: {
        Row: {
          id: string;
          store_id: string;
          business_date: string;
          status: 'OPEN' | 'CLOSED';
          opening_float_paise: number;
          opened_at: string;
          opened_by: string;
          opening_notes: string | null;
          closed_at: string | null;
          closed_by: string | null;
          closing_notes: string | null;
          close_acknowledgements: Json;
          amendment_pending: boolean;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          store_id: string;
          business_date: string;
          status?: 'OPEN' | 'CLOSED';
          opening_float_paise?: number;
          opened_at?: string;
          opened_by: string;
          opening_notes?: string | null;
          closed_at?: string | null;
          closed_by?: string | null;
          closing_notes?: string | null;
          close_acknowledgements?: Json;
          amendment_pending?: boolean;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          store_id?: string;
          business_date?: string;
          status?: 'OPEN' | 'CLOSED';
          opening_float_paise?: number;
          opened_at?: string;
          opened_by?: string;
          opening_notes?: string | null;
          closed_at?: string | null;
          closed_by?: string | null;
          closing_notes?: string | null;
          close_acknowledgements?: Json;
          amendment_pending?: boolean;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      business_day_events: {
        Row: {
          id: string;
          business_day_id: string;
          store_id: string;
          event_type:
            | 'OPENED'
            | 'CLOSED'
            | 'CASH_RECONCILED'
            | 'Z_REPORT_GENERATED'
            | 'Z_REPORT_AMENDED'
            | 'AMENDMENT_REQUIRED';
          actor_id: string | null;
          actor_role: 'owner' | 'staff' | 'system';
          reason: string | null;
          metadata: Json;
          created_at: string;
        };
        Insert: {
          id?: string;
          business_day_id: string;
          store_id: string;
          event_type:
            | 'OPENED'
            | 'CLOSED'
            | 'CASH_RECONCILED'
            | 'Z_REPORT_GENERATED'
            | 'Z_REPORT_AMENDED'
            | 'AMENDMENT_REQUIRED';
          actor_id?: string | null;
          actor_role: 'owner' | 'staff' | 'system';
          reason?: string | null;
          metadata?: Json;
          created_at?: string;
        };
        Update: {
          id?: string;
          business_day_id?: string;
          store_id?: string;
          event_type?:
            | 'OPENED'
            | 'CLOSED'
            | 'CASH_RECONCILED'
            | 'Z_REPORT_GENERATED'
            | 'Z_REPORT_AMENDED'
            | 'AMENDMENT_REQUIRED';
          actor_id?: string | null;
          actor_role?: 'owner' | 'staff' | 'system';
          reason?: string | null;
          metadata?: Json;
          created_at?: string;
        };
        Relationships: [];
      };
      cash_reconciliations: {
        Row: {
          id: string;
          business_day_id: string;
          store_id: string;
          business_date: string;
          revision: number;
          opening_float_paise: number;
          cash_sales_paise: number;
          authorized_payouts_paise: number;
          expected_closing_cash_paise: number;
          counted_cash_paise: number;
          difference_paise: number;
          status: 'BALANCED' | 'OVER' | 'SHORT';
          responsible_staff_member_id: string | null;
          notes: string | null;
          reconciled_by: string;
          created_at: string;
        };
        Insert: {
          id?: string;
          business_day_id: string;
          store_id: string;
          business_date: string;
          revision: number;
          opening_float_paise: number;
          cash_sales_paise: number;
          authorized_payouts_paise?: number;
          expected_closing_cash_paise: number;
          counted_cash_paise: number;
          difference_paise: number;
          status: 'BALANCED' | 'OVER' | 'SHORT';
          responsible_staff_member_id?: string | null;
          notes?: string | null;
          reconciled_by: string;
          created_at?: string;
        };
        Update: {
          id?: string;
          business_day_id?: string;
          store_id?: string;
          business_date?: string;
          revision?: number;
          opening_float_paise?: number;
          cash_sales_paise?: number;
          authorized_payouts_paise?: number;
          expected_closing_cash_paise?: number;
          counted_cash_paise?: number;
          difference_paise?: number;
          status?: 'BALANCED' | 'OVER' | 'SHORT';
          responsible_staff_member_id?: string | null;
          notes?: string | null;
          reconciled_by?: string;
          created_at?: string;
        };
        Relationships: [];
      };
      refunds: {
        Row: {
          id: string;
          order_id: string;
          reason: string;
          approved_by: string | null;
          refund_paise: number;
          method: string;
          created_at: string;
        };
        Insert: {
          id?: string;
          order_id: string;
          reason: string;
          approved_by?: string | null;
          refund_paise: number;
          method: string;
          created_at?: string;
        };
        Update: {
          id?: string;
          order_id?: string;
          reason?: string;
          approved_by?: string | null;
          refund_paise?: number;
          method?: string;
          created_at?: string;
        };
        Relationships: [];
      };
      z_reports: {
        Row: {
          id: string;
          store_id: string;
          cashier_id: string;
          shift_id: string | null;
          shift_date: string;
          gross_sales_paise: number;
          cash_collected_paise: number;
          upi_collected_paise: number;
          card_collected_paise: number;
          cash_discrepancy_paise: number;
          total_orders: number;
          created_at: string;
          business_day_id: string | null;
          version: number | null;
          report_type: string | null;
          status: string | null;
          previous_report_id: string | null;
          discount_paise: number;
          taxable_sales_paise: number;
          tax_paise: number;
          cgst_paise: number;
          sgst_paise: number;
          net_sales_paise: number;
          total_collected_paise: number;
          average_order_value_paise: number;
          opening_float_paise: number;
          expected_cash_paise: number;
          counted_cash_paise: number | null;
          cash_reconciliation_id: string | null;
          cash_reconciliation_status: string | null;
          pending_delayed_count: number;
          pending_delayed_total_paise: number;
          approved_delayed_count: number;
          rejected_delayed_count: number;
          payment_discrepancy_count: number;
          included_order_ids: string[];
          added_order_ids: string[];
          amendment_reason: string | null;
          amendment_trigger: string | null;
          content_hash: string | null;
          generated_by: string | null;
          generated_at: string | null;
          report_data: Json;
        };
        Insert: {
          id?: string;
          store_id: string;
          cashier_id: string;
          shift_id?: string | null;
          shift_date: string;
          gross_sales_paise?: number;
          cash_collected_paise?: number;
          upi_collected_paise?: number;
          card_collected_paise?: number;
          cash_discrepancy_paise?: number;
          total_orders?: number;
          created_at?: string;
          business_day_id?: string | null;
          version?: number | null;
          report_type?: string | null;
          status?: string | null;
          previous_report_id?: string | null;
          discount_paise?: number;
          taxable_sales_paise?: number;
          tax_paise?: number;
          cgst_paise?: number;
          sgst_paise?: number;
          net_sales_paise?: number;
          total_collected_paise?: number;
          average_order_value_paise?: number;
          opening_float_paise?: number;
          expected_cash_paise?: number;
          counted_cash_paise?: number | null;
          cash_reconciliation_id?: string | null;
          cash_reconciliation_status?: string | null;
          pending_delayed_count?: number;
          pending_delayed_total_paise?: number;
          approved_delayed_count?: number;
          rejected_delayed_count?: number;
          payment_discrepancy_count?: number;
          included_order_ids?: string[];
          added_order_ids?: string[];
          amendment_reason?: string | null;
          amendment_trigger?: string | null;
          content_hash?: string | null;
          generated_by?: string | null;
          generated_at?: string | null;
          report_data?: Json;
        };
        Update: {
          id?: string;
          store_id?: string;
          cashier_id?: string;
          shift_id?: string | null;
          shift_date?: string;
          gross_sales_paise?: number;
          cash_collected_paise?: number;
          upi_collected_paise?: number;
          card_collected_paise?: number;
          cash_discrepancy_paise?: number;
          total_orders?: number;
          created_at?: string;
          business_day_id?: string | null;
          version?: number | null;
          report_type?: string | null;
          status?: string | null;
          previous_report_id?: string | null;
          discount_paise?: number;
          taxable_sales_paise?: number;
          tax_paise?: number;
          cgst_paise?: number;
          sgst_paise?: number;
          net_sales_paise?: number;
          total_collected_paise?: number;
          average_order_value_paise?: number;
          opening_float_paise?: number;
          expected_cash_paise?: number;
          counted_cash_paise?: number | null;
          cash_reconciliation_id?: string | null;
          cash_reconciliation_status?: string | null;
          pending_delayed_count?: number;
          pending_delayed_total_paise?: number;
          approved_delayed_count?: number;
          rejected_delayed_count?: number;
          payment_discrepancy_count?: number;
          included_order_ids?: string[];
          added_order_ids?: string[];
          amendment_reason?: string | null;
          amendment_trigger?: string | null;
          content_hash?: string | null;
          generated_by?: string | null;
          generated_at?: string | null;
          report_data?: Json;
        };
        Relationships: [];
      };
    };
    Views: Record<string, never>;
    Functions: {
      prepare_live_checkout: {
        Args: {
          p_order_id: string;
          p_terminal_id?: string | null;
          p_items?: Json;
          p_discount_percent?: number;
          p_discount_type?: string | null;
          p_discount_reason?: string | null;
          p_payments?: Json;
          p_expected_subtotal_paise?: number | null;
          p_expected_total_paise?: number | null;
          p_staff_member_id?: string | null;
          p_billing_session_id?: string | null;
          p_ttl_seconds?: number;
        };
        Returns: Json;
      };
      prepare_live_checkout_as_staff: {
        Args: {
          p_session_token_hash: string;
          p_order_id: string;
          p_terminal_id?: string | null;
          p_items?: Json;
          p_discount_percent?: number;
          p_discount_type?: string | null;
          p_discount_reason?: string | null;
          p_payments?: Json;
          p_expected_subtotal_paise?: number | null;
          p_expected_total_paise?: number | null;
          p_staff_member_id?: string | null;
          p_billing_session_id?: string | null;
          p_ttl_seconds?: number;
        };
        Returns: Json;
      };
      complete_pos_checkout: {
        Args: {
          p_order_id: string;
          p_terminal_id?: string | null;
          p_token_terminal?: string;
          p_token_seq?: number | null;
          p_items: Json;
          p_discount_percent?: number;
          p_discount_type?: string | null;
          p_discount_reason?: string | null;
          p_payments: Json;
          p_client_completed_at?: string | null;
          p_business_date?: string | null;
          p_cashier_id?: string | null;
          p_expected_subtotal_paise?: number | null;
          p_expected_total_paise?: number | null;
          p_staff_member_id?: string | null;
          p_billing_session_id?: string | null;
          p_live_checkout_token?: string | null;
          p_submission_mode?: string;
        };
        Returns: Json;
      };
      review_delayed_offline_order: {
        Args: {
          p_delayed_order_id: string;
          p_decision: string;
          p_reason?: string | null;
          p_approval_date_choice?: string;
          p_approved_business_date?: string | null;
        };
        Returns: Json;
      };
      start_billing_session: {
        Args: {
          p_store_id: string;
          p_terminal_id: string;
          p_staff_member_id?: string | null;
        };
        Returns: Json;
      };
      stop_billing_session: {
        Args: {
          p_session_id: string;
          p_stop_reason?: string | null;
        };
        Returns: Json;
      };
      get_active_billing_session: {
        Args: {
          p_terminal_id: string;
        };
        Returns: Json;
      };
      get_terminal_billing_status: {
        Args: {
          p_terminal_id?: string | null;
        };
        Returns: Json;
      };
      list_store_active_cashiers: {
        Args: {
          p_store_id?: string | null;
        };
        Returns: Json;
      };
      correct_payment_method: {
        Args: {
          p_payment_id: string;
          p_new_method: string;
          p_reason: string;
        };
        Returns: Database['public']['Tables']['payment_corrections']['Row'];
      };
      set_staff_member_pin: {
        Args: {
          p_staff_member_id: string;
          p_pin_hash: string;
        };
        Returns: Json;
      };
      verify_staff_session_token: {
        Args: {
          p_session_token_hash: string;
        };
        Returns: Json;
      };
      list_store_active_cashiers_as_staff: {
        Args: {
          p_session_token_hash: string;
        };
        Returns: Json;
      };
      start_billing_session_as_staff: {
        Args: {
          p_session_token_hash: string;
          p_terminal_id?: string | null;
        };
        Returns: Json;
      };
      stop_billing_session_as_staff: {
        Args: {
          p_session_token_hash: string;
          p_session_id: string;
          p_stop_reason?: string | null;
        };
        Returns: Json;
      };
      ensure_active_billing_session: {
        Args: {
          p_store_id?: string | null;
          p_terminal_id?: string | null;
          p_staff_member_id?: string | null;
        };
        Returns: Json;
      };
      ensure_active_billing_session_as_staff: {
        Args: {
          p_session_token_hash: string;
          p_terminal_id?: string | null;
        };
        Returns: Json;
      };
      create_staff_auth_session: {
        Args: {
          p_staff_member_id: string;
          p_store_id: string;
          p_token_hash: string;
          p_expires_at: string;
          p_ip_address?: string | null;
          p_user_agent?: string | null;
        };
        Returns: Json;
      };
      logout_staff_session: {
        Args: {
          p_session_token_hash: string;
          p_revoked_reason?: string | null;
          p_stop_reason?: string | null;
          p_terminal_id?: string | null;
        };
        Returns: Json;
      };
      open_business_day: {
        Args: {
          p_store_id: string;
          p_business_date?: string | null;
          p_opening_float_paise?: number;
          p_notes?: string | null;
        };
        Returns: Json;
      };
      close_business_day: {
        Args: {
          p_business_day_id: string;
          p_closing_notes?: string | null;
          p_acknowledge_unresolved?: boolean;
        };
        Returns: Json;
      };
      close_business_day_and_stop_billing: {
        Args: {
          p_business_day_id: string;
          p_closing_notes?: string | null;
          p_acknowledge_unresolved?: boolean;
          p_stop_reason?: string | null;
        };
        Returns: Json;
      };
      get_business_day_overview: {
        Args: {
          p_store_id: string;
          p_business_date?: string | null;
        };
        Returns: Json;
      };
      list_business_days: {
        Args: {
          p_store_id: string;
          p_limit?: number;
        };
        Returns: Json;
      };
      record_cash_reconciliation: {
        Args: {
          p_business_day_id: string;
          p_counted_cash_paise: number;
          p_responsible_staff_member_id?: string | null;
          p_notes?: string | null;
        };
        Returns: Json;
      };
      generate_business_day_z_report: {
        Args: {
          p_business_day_id: string;
          p_reason?: string | null;
        };
        Returns: Json;
      };
      get_terminal_billing_status_as_staff: {
        Args: {
          p_session_token_hash: string;
          p_terminal_id?: string | null;
        };
        Returns: Json;
      };
      complete_pos_checkout_as_staff: {
        Args: {
          p_session_token_hash: string;
          p_order_id: string;
          p_terminal_id?: string | null;
          p_token_terminal?: string;
          p_token_seq?: number | null;
          p_items: Json;
          p_discount_percent?: number;
          p_discount_type?: string | null;
          p_discount_reason?: string | null;
          p_payments: Json;
          p_client_completed_at?: string | null;
          p_business_date?: string | null;
          p_expected_subtotal_paise?: number | null;
          p_expected_total_paise?: number | null;
          p_staff_member_id?: string | null;
          p_billing_session_id?: string | null;
          p_live_checkout_token?: string | null;
          p_submission_mode?: string;
        };
        Returns: Json;
      };
      resolve_business_date: {
        Args: {
          p_store_id: string;
          p_at?: string | null;
        };
        Returns: string;
      };
      get_owner_financial_dashboard: {
        Args: {
          p_store_id: string;
        };
        Returns: Json;
      };
      get_finalized_sales_summary: {
        Args: {
          p_store_id?: string | null;
          p_start_date?: string | null;
          p_end_date?: string | null;
        };
        Returns: Json;
      };
      get_owner_sales_report: {
        Args: {
          p_store_id?: string | null;
          p_start_date?: string | null;
          p_end_date?: string | null;
        };
        Returns: Json;
      };
      get_finalized_sales_summary_as_staff: {
        Args: {
          p_session_token_hash: string;
          p_start_date?: string | null;
          p_end_date?: string | null;
        };
        Returns: Json;
      };
      get_finalized_orders_for_date_range: {
        Args: {
          p_store_id?: string | null;
          p_start_date?: string | null;
          p_end_date?: string | null;
          p_limit?: number;
        };
        Returns: Json;
      };
      get_finalized_orders_for_date_range_as_staff: {
        Args: {
          p_session_token_hash: string;
          p_start_date?: string | null;
          p_end_date?: string | null;
          p_limit?: number;
        };
        Returns: Json;
      };
      get_user_role: {
        Args: Record<PropertyKey, never>;
        Returns: string;
      };
      get_user_store_id: {
        Args: Record<PropertyKey, never>;
        Returns: string;
      };
      get_order_paid_paise: {
        Args: {
          target_order_id: string;
        };
        Returns: number;
      };
      bootstrap_initial_owner: {
        Args: {
          target_email: string;
        };
        Returns: string;
      };
      provision_staff_from_invitation: {
        Args: {
          p_user_id: string;
          p_email: string;
        };
        Returns: undefined;
      };
      assert_active_store_owner: {
        Args: {
          p_store_id: string;
        };
        Returns: Database['public']['Tables']['profiles']['Row'];
      };
      compute_business_day_financials: {
        Args: {
          p_store_id: string;
          p_business_date: string;
        };
        Returns: Json;
      };
      business_day_financial_fingerprint: {
        Args: {
          p_financials: Json;
          p_cash_reconciliation_id: string | null;
        };
        Returns: string;
      };
      business_day_cash_position: {
        Args: {
          p_business_day_id: string;
          p_opening_float_paise: number;
          p_financials: Json;
        };
        Returns: Json;
      };
      compute_business_day_unresolved_items: {
        Args: {
          p_store_id: string;
          p_business_date: string;
          p_financials: Json;
          p_cash_position: Json;
          p_current_business_date: string;
        };
        Returns: Json;
      };
      business_day_unresolved_items: {
        Args: {
          p_store_id: string;
          p_business_date: string;
          p_financials: Json;
          p_cash_position: Json;
        };
        Returns: Json;
      };
      log_business_day_event: {
        Args: {
          p_business_day_id: string;
          p_store_id: string;
          p_event_type: string;
          p_actor_id: string;
          p_reason: string | null;
          p_metadata: Json;
        };
        Returns: undefined;
      };
      generate_business_day_z_report_internal: {
        Args: {
          p_business_day_id: string;
          p_actor_id: string;
          p_trigger: string;
          p_reason: string | null;
        };
        Returns: Json;
      };
      assert_valid_staff_session: {
        Args: {
          p_session_token_hash: string;
        };
        Returns: {
          session_id: string;
          staff_member_id: string;
          store_id: string;
          full_name: string;
          cashier_code: string;
          expires_at: string;
        }[];
      };
      normalize_checkout_payments: {
        Args: {
          p_payments: Json;
        };
        Returns: Json;
      };
      resolve_and_price_checkout_items: {
        Args: {
          p_items: Json;
          p_discount_percent?: number;
          p_discount_type?: string | null;
          p_expected_subtotal_paise?: number | null;
          p_expected_total_paise?: number | null;
        };
        Returns: Json;
      };
      compute_checkout_payload_hash: {
        Args: {
          p_store_id: string;
          p_terminal_id: string;
          p_billing_session_id: string;
          p_order_id: string;
          p_actor_type: string;
          p_actor_id: string;
          p_resolved_staff_member_id: string | null;
          p_resolved_items: Json;
          p_discount_basis_points: number;
          p_discount_type: string | null;
          p_discount_reason: string | null;
          p_subtotal_paise: number;
          p_discount_paise: number;
          p_tax_paise: number;
          p_cgst_paise: number;
          p_sgst_paise: number;
          p_total_paise: number;
          p_normalized_payments: Json;
        };
        Returns: string;
      };
      compute_finalized_sales_summary_internal: {
        Args: {
          p_store_id: string;
          p_start_date?: string | null;
          p_end_date?: string | null;
        };
        Returns: Json;
      };
      get_finalized_orders_for_date_range_internal: {
        Args: {
          p_store_id: string;
          p_start_date?: string | null;
          p_end_date?: string | null;
          p_limit?: number;
        };
        Returns: Json;
      };
      ensure_active_billing_session_internal: {
        Args: {
          p_store_id: string;
          p_terminal_id?: string | null;
          p_actor_user_id?: string | null;
          p_actor_staff_member_id?: string | null;
          p_actor_name?: string | null;
          p_staff_name?: string | null;
          p_cashier_code?: string | null;
          p_auth_type?: string;
          p_activation_source?: string;
        };
        Returns: Json;
      };
    };
    Enums: Record<string, never>;
    CompositeTypes: Record<string, never>;
  };
}
