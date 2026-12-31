// settle.rs
use anchor_lang::prelude::*;

use crate::constants::*;
use crate::ed25519::verify_ed25519_intent;
use crate::error::PatError;
use crate::events::PaymentSettled;
use crate::state::*;

#[derive(Accounts)]
#[instruction(intent: PaymentIntent)]
pub struct Settle<'info> {
    /// Fronts the `Payment` rent and receives reimbursement from `rent_reserve`.
    #[account(mut)]
    pub settler: Signer<'info>,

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

    #[account(mut, address = intent.merchant @ PatError::MerchantMismatch)]
    pub merchant: SystemAccount<'info>,

    /// Acts as both the settlement record and replay guard via `init`.
    #[account(
        init,
        payer = settler,
        space = Payment::SPACE,
        seeds = [PAYMENT_SEED, reservation.key().as_ref(), intent.payment_id.as_ref()],
        bump,
    )]
    pub payment: Account<'info, Payment>,

    /// CHECK: Pinned to the instructions sysvar to prevent forged ed25519 verification data.
    pub instructions_sysvar: UncheckedAccount<'info>,

    pub system_program: Program<'info, System>,
}

pub(crate) fn credit(info: &AccountInfo<'_>, amount: u64) -> Result<()> {
    let mut lamports = info.try_borrow_mut_lamports()?;
    **lamports = lamports
        .checked_add(amount)
        .ok_or_else(|| error!(PatError::Overflow))?;
    Ok(())
}

pub fn handle_settle(ctx: Context<Settle<'_>>, intent: PaymentIntent) -> Result<()> {
    let clock = Clock::get()?;
    let now = clock.unix_timestamp;
    let reservation_key = ctx.accounts.reservation.key();

    verify_ed25519_intent(
        &ctx.accounts.instructions_sysvar.to_account_info(),
        &intent.payer,
        &intent.signing_bytes(),
    )?;

    {
        let r = &ctx.accounts.reservation;
        require!(r.delegate.is_none(), PatError::ReservationIsDelegated);
        intent.check_binding(&reservation_key, r)?;
        intent.validate_window(r)?;
        require!(intent.created_at >= r.created_at, PatError::InvalidIntentWindow);
        r.check_can_settle(intent.amount, now)?;
    }

    let rent = Rent::get()?;
    let payment_rent = rent.minimum_balance(Payment::SPACE);

    let reimbursement;
    {
        let r = &mut ctx.accounts.reservation;
        reimbursement = payment_rent.min(r.rent_reserve);
        r.commit(intent.amount)?;
        r.rent_reserve -= reimbursement;
    }

    {
        let p = &mut ctx.accounts.payment;
        p.payment_id = intent.payment_id;
        p.reservation = reservation_key;
        p.payer = intent.payer;
        p.merchant = intent.merchant;
        p.amount = intent.amount;
        p.status = PaymentStatus::Settled;
        p.intent_created_at = intent.created_at;
        p.settled_at = now;
        p.settled_slot = clock.slot;
        p.sequence = intent.sequence;
        p.rail = PaymentRail::Qr;
        p.mint = None;
        p.bump = ctx.bumps.payment;
    }

    let payout = intent
        .amount
        .checked_add(reimbursement)
        .ok_or_else(|| error!(PatError::Overflow))?;
    let reservation_info = ctx.accounts.reservation.to_account_info();
    {
        let mut lamports = reservation_info.try_borrow_mut_lamports()?;
        **lamports = lamports
            .checked_sub(payout)
            .ok_or_else(|| error!(PatError::Overflow))?;
    }
    credit(&ctx.accounts.merchant.to_account_info(), intent.amount)?;
    credit(&ctx.accounts.settler.to_account_info(), reimbursement)?;

    let required = {
        let r = &ctx.accounts.reservation;
        let available = r
            .capacity
            .checked_sub(r.committed)
            .ok_or_else(|| error!(PatError::Overflow))?;
        rent.minimum_balance(Reservation::SPACE)
            .checked_add(available)
            .and_then(|v| v.checked_add(r.rent_reserve))
            .ok_or_else(|| error!(PatError::Overflow))?
    };
    require!(
        reservation_info.lamports() >= required,
        PatError::LamportInvariantBroken
    );

    let r = &ctx.accounts.reservation;
    emit!(PaymentSettled {
        reservation: reservation_key,
        payment: ctx.accounts.payment.key(),
        payment_id: intent.payment_id,
        payer: intent.payer,
        merchant: intent.merchant,
        settler: ctx.accounts.settler.key(),
        amount: intent.amount,
        sequence: intent.sequence,
        intent_created_at: intent.created_at,
        settled_at: now,
        settled_slot: clock.slot,
        committed_total: r.committed,
        payments_settled: r.payments_settled,
        rail: PaymentRail::Qr,
        mint: None,
    });

    Ok(())
}
