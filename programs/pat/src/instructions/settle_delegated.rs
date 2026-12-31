// settle_delegated.rs
use anchor_lang::prelude::*;
use anchor_spl::token::{transfer_checked, Mint, Token, TokenAccount, TransferChecked};

use crate::constants::*;
use crate::error::PatError;
use crate::events::PaymentSettled;
use crate::instructions::settle::credit;
use crate::state::*;

#[derive(Accounts)]
#[instruction(payment_id: [u8; 32])]
pub struct SettleDelegated<'info> {
    /// Fronts `Payment` rent and receives reimbursement from `rent_reserve`.
    #[account(mut)]
    pub delegate: Signer<'info>,

    #[account(
        mut,
        seeds = [
            RESERVATION_SEED,
            reservation.owner.as_ref(),
            &reservation.reservation_id.to_le_bytes()
        ],
        bump = reservation.bump,
    )]
    pub reservation: Account<'info, Reservation>,

    #[account(
        seeds = [MERCHANT_SEED, &merchant_entry.code.to_le_bytes()],
        bump = merchant_entry.bump,
    )]
    pub merchant_entry: Account<'info, Merchant>,

    /// Must match the reservation's mint; SOL reservations cannot settle here.
    #[account(constraint = Some(mint.key()) == reservation.mint @ PatError::MintMismatch)]
    pub mint: Account<'info, Mint>,

    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = reservation,
    )]
    pub vault: Account<'info, TokenAccount>,

    #[account(
        mut,
        token::mint = mint,
        constraint = merchant_token_account.owner == merchant_entry.payout @ PatError::MerchantMismatch,
    )]
    pub merchant_token_account: Account<'info, TokenAccount>,

    /// Acts as both the settlement record and replay guard via `init`.
    #[account(
        init,
        payer = delegate,
        space = Payment::SPACE,
        seeds = [PAYMENT_SEED, reservation.key().as_ref(), payment_id.as_ref()],
        bump,
    )]
    pub payment: Account<'info, Payment>,

    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

pub fn handle_settle_delegated(
    ctx: Context<SettleDelegated<'_>>,
    payment_id: [u8; 32],
    amount: u64,
) -> Result<()> {
    let clock = Clock::get()?;
    let now = clock.unix_timestamp;
    let reservation_key = ctx.accounts.reservation.key();
    let delegate_key = ctx.accounts.delegate.key();
    let mint_key = ctx.accounts.mint.key();
    let decimals = ctx.accounts.mint.decimals;
    let merchant_owner = ctx.accounts.merchant_entry.payout;

    let (sequence, owner, reservation_id, bump) = {
        let r = &ctx.accounts.reservation;
        let expected = r
            .delegate
            .ok_or_else(|| error!(PatError::ReservationNotDelegated))?;
        require_keys_eq!(expected, delegate_key, PatError::NotDelegate);
        // Live payments only; the grace period applies to offline intents.
        require!(now < r.expires_at, PatError::ReservationExpired);
        r.check_can_settle(amount, now)?;
        (r.payments_settled, r.owner, r.reservation_id, r.bump)
    };

    let rent = Rent::get()?;
    let payment_rent = rent.minimum_balance(Payment::SPACE);

    let reimbursement;
    {
        let r = &mut ctx.accounts.reservation;
        reimbursement = payment_rent.min(r.rent_reserve);
        r.commit(amount)?;
        r.rent_reserve -= reimbursement;
    }

    {
        let p = &mut ctx.accounts.payment;
        p.payment_id = payment_id;
        p.reservation = reservation_key;
        p.payer = owner;
        p.merchant = merchant_owner;
        p.amount = amount;
        p.status = PaymentStatus::Settled;
        p.intent_created_at = now;
        p.settled_at = now;
        p.settled_slot = clock.slot;
        p.sequence = sequence;
        p.rail = PaymentRail::Ussd;
        p.mint = Some(mint_key);
        p.bump = ctx.bumps.payment;
    }

    let id_bytes = reservation_id.to_le_bytes();
    let signer_seeds: &[&[&[u8]]] = &[&[RESERVATION_SEED, owner.as_ref(), &id_bytes, &[bump]]];
    transfer_checked(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.key(),
            TransferChecked {
                from: ctx.accounts.vault.to_account_info(),
                mint: ctx.accounts.mint.to_account_info(),
                to: ctx.accounts.merchant_token_account.to_account_info(),
                authority: ctx.accounts.reservation.to_account_info(),
            },
            signer_seeds,
        ),
        amount,
        decimals,
    )?;

    let reservation_info = ctx.accounts.reservation.to_account_info();
    {
        let mut lamports = reservation_info.try_borrow_mut_lamports()?;
        **lamports = lamports
            .checked_sub(reimbursement)
            .ok_or_else(|| error!(PatError::Overflow))?;
    }
    credit(&ctx.accounts.delegate.to_account_info(), reimbursement)?;

    ctx.accounts.vault.reload()?;
    let (uncommitted, required) = {
        let r = &ctx.accounts.reservation;
        let uncommitted = r
            .capacity
            .checked_sub(r.committed)
            .ok_or_else(|| error!(PatError::Overflow))?;
        let required = rent
            .minimum_balance(Reservation::SPACE)
            .checked_add(r.rent_reserve)
            .ok_or_else(|| error!(PatError::Overflow))?;
        (uncommitted, required)
    };
    require!(
        ctx.accounts.vault.amount >= uncommitted,
        PatError::TokenInvariantBroken
    );
    require!(
        reservation_info.lamports() >= required,
        PatError::LamportInvariantBroken
    );

    let r = &ctx.accounts.reservation;
    emit!(PaymentSettled {
        reservation: reservation_key,
        payment: ctx.accounts.payment.key(),
        payment_id,
        payer: owner,
        merchant: merchant_owner,
        settler: delegate_key,
        amount,
        sequence,
        intent_created_at: now,
        settled_at: now,
        settled_slot: clock.slot,
        committed_total: r.committed,
        payments_settled: r.payments_settled,
        rail: PaymentRail::Ussd,
        mint: Some(mint_key),
    });

    Ok(())
}
