import { and, eq } from "drizzle-orm"
import { describe, expect, it } from "vitest"

import * as schema from "../../db/schema/index.js"
import {
  getAdminSessionCookie,
  getIntegrationDb,
  getIntegrationRequest,
  useIntegrationHarness,
} from "./harness.js"
import { seedCup, seedCustomer, seedLid, seedNonStockItem } from "./fixtures.js"

describe("inventory, order, and invoice integration", () => {
  useIntegrationHarness()

  it("records stock intake and exposes truthful cup ledger balances", async () => {
    const api = await getIntegrationRequest()
    const adminCookie = await getAdminSessionCookie()
    const cup = await seedCup()

    const intakeResponse = await api
      .post("/inventory/stock-intake")
      .set("Cookie", adminCookie)
      .send({
        itemType: "cup",
        cupId: cup.id,
        quantity: 120,
        note: "Initial cup intake",
        reference: "INTAKE-001",
      })

    expect(intakeResponse.status).toBe(201)
    expect(intakeResponse.body.movement.movementType).toBe("stock_in")
    expect(intakeResponse.body.movement.quantity).toBe(120)
    expect(intakeResponse.body.movement.cupId).toBe(cup.id)

    const balanceResponse = await api
      .get(`/inventory/balances/${cup.id}`)
      .set("Cookie", adminCookie)

    expect(balanceResponse.status).toBe(200)
    expect(balanceResponse.body.balance).toMatchObject({
      item_type: "cup",
      on_hand: 120,
      reserved: 0,
      available: 120,
    })

    const movementsResponse = await api
      .get("/inventory/movements")
      .query({ cup_id: cup.id })
      .set("Cookie", adminCookie)

    expect(movementsResponse.status).toBe(200)
    expect(movementsResponse.body.movements).toHaveLength(1)
    expect(movementsResponse.body.movements[0]).toMatchObject({
      item_type: "cup",
      movement_type: "stock_in",
      quantity: 120,
      order_id: null,
      order_item_id: null,
      note: "Initial cup intake",
      reference: "INTAKE-001",
    })
  })

  it("reserves tracked inventory on order creation without creating fake non-stock movements", async () => {
    const api = await getIntegrationRequest()
    const adminCookie = await getAdminSessionCookie()
    const customer = await seedCustomer()
    const cup = await seedCup()
    const lid = await seedLid()
    const nonStockItem = await seedNonStockItem()
    const db = await getIntegrationDb()

    await stockIntake(api, adminCookie, {
      itemType: "cup",
      cupId: cup.id,
      quantity: 40,
    })
    await stockIntake(api, adminCookie, {
      itemType: "lid",
      lidId: lid.id,
      quantity: 30,
    })

    const createOrderResponse = await api
      .post("/orders")
      .set("Cookie", adminCookie)
      .send({
        customer_id: customer.id,
        notes: "Integration reservation test",
        line_items: [
          { item_type: "cup", cup_id: cup.id, quantity: 12 },
          { item_type: "lid", lid_id: lid.id, quantity: 8 },
          {
            item_type: "non_stock_item",
            non_stock_item_id: nonStockItem.id,
            quantity: 3,
          },
        ],
      })

    expect(createOrderResponse.status).toBe(201)
    expect(createOrderResponse.body.order.status).toBe("pending")
    expect(
      createOrderResponse.body.order.items.map(
        (item: { item_type: string }) => item.item_type
      )
    ).toEqual(["cup", "lid", "non_stock_item"])

    const cupBalance = await getCupBalance(api, adminCookie, cup.id)
    expect(cupBalance).toMatchObject({
      item_type: "cup",
      on_hand: 40,
      reserved: 12,
      available: 28,
    })

    const lidBalance = await getLidBalance(api, adminCookie, lid.id)
    expect(lidBalance).toMatchObject({
      item_type: "lid",
      on_hand: 30,
      reserved: 8,
      available: 22,
    })

    const movementsForOrder = await db.query.inventoryMovements.findMany({
      where: eq(
        schema.inventoryMovements.orderId,
        createOrderResponse.body.order.id
      ),
      orderBy: (inventoryMovements, { asc }) => [
        asc(inventoryMovements.createdAt),
      ],
    })

    expect(movementsForOrder).toHaveLength(2)
    expect(
      movementsForOrder.map((movement) => ({
        itemType: movement.itemType,
        movementType: movement.movementType,
        quantity: movement.quantity,
      }))
    ).toEqual([
      { itemType: "cup", movementType: "reserve", quantity: 12 },
      { itemType: "lid", movementType: "reserve", quantity: 8 },
    ])
  })

  it("creates paper bowl order lines and reserves the referenced bowl inventory", async () => {
    const api = await getIntegrationRequest()
    const adminCookie = await getAdminSessionCookie()
    const customer = await seedCustomer()
    const db = await getIntegrationDb()
    const [paperBowl] = await db
      .insert(schema.paperBowls)
      .values({
        sku: "INT-PB-WHITE-320CC",
        size: "320cc",
        color: "white",
        diameterMm: 89,
        costPrice: "4.16",
        defaultSellPrice: "4.16",
      })
      .returning()

    if (!paperBowl) {
      throw new Error("Failed to seed paper bowl fixture")
    }

    const shortageOrderResponse = await api
      .post("/orders")
      .set("Cookie", adminCookie)
      .send({
        customer_id: customer.id,
        line_items: [
          {
            item_type: "paper_bowl",
            paper_bowl_id: paperBowl.id,
            quantity: 4,
          },
        ],
      })

    expect(shortageOrderResponse.status).toBe(201)
    const shortageBalancesResponse = await api
      .get("/inventory/balances")
      .query({ item_type: "paper_bowl" })
      .set("Cookie", adminCookie)
    expect(shortageBalancesResponse.body.balances[0]).toMatchObject({
      on_hand: 0,
      reserved: 4,
      available: -4,
    })

    const cancelShortageOrderResponse = await api
      .patch(`/orders/${shortageOrderResponse.body.order.id}/cancel`)
      .set("Cookie", adminCookie)

    expect(cancelShortageOrderResponse.status).toBe(200)
    expect(cancelShortageOrderResponse.body.order.status).toBe("canceled")

    const intakeResponse = await api
      .post("/inventory/stock-intake")
      .set("Cookie", adminCookie)
      .send({
        itemType: "paper_bowl",
        paperBowlId: paperBowl.id,
        quantity: 40,
        reference: "INT-PAPER-BOWL-STOCK",
      })

    expect(intakeResponse.status).toBe(201)

    const createOrderResponse = await api
      .post("/orders")
      .set("Cookie", adminCookie)
      .send({
        customer_id: customer.id,
        line_items: [
          {
            item_type: "paper_bowl",
            paper_bowl_id: paperBowl.id,
            quantity: 12,
          },
        ],
      })

    expect(createOrderResponse.status).toBe(201)
    expect(createOrderResponse.body.order.items[0]).toMatchObject({
      item_type: "paper_bowl",
      paper_bowl: {
        id: paperBowl.id,
        sku: paperBowl.sku,
        name: "320cc White Paper Bowl",
        diameter_mm: 89,
      },
      quantity: 12,
      unit_sell_price: "4.16",
    })

    const balancesResponse = await api
      .get("/inventory/balances")
      .query({ item_type: "paper_bowl" })
      .set("Cookie", adminCookie)

    expect(balancesResponse.status).toBe(200)
    expect(balancesResponse.body.balances).toContainEqual(
      expect.objectContaining({
        item_type: "paper_bowl",
        paper_bowl: expect.objectContaining({ id: paperBowl.id }),
        on_hand: 40,
        reserved: 12,
        available: 28,
      })
    )

    const movements = await db.query.inventoryMovements.findMany({
      where: eq(
        schema.inventoryMovements.orderId,
        createOrderResponse.body.order.id
      ),
    })

    expect(movements).toHaveLength(1)
    expect(movements[0]).toMatchObject({
      itemType: "paper_bowl",
      paperBowlId: paperBowl.id,
      movementType: "reserve",
      quantity: 12,
    })

    const updateOrderResponse = await api
      .patch(`/orders/${createOrderResponse.body.order.id}`)
      .set("Cookie", adminCookie)
      .send({
        line_items: [
          {
            id: createOrderResponse.body.order.items[0].id,
            item_type: "paper_bowl",
            paper_bowl_id: paperBowl.id,
            quantity: 15,
          },
        ],
      })

    expect(updateOrderResponse.status).toBe(200)
    expect(updateOrderResponse.body.order.items[0].quantity).toBe(15)

    const invoiceResponse = await api
      .get(`/orders/${createOrderResponse.body.order.id}/invoice`)
      .set("Cookie", adminCookie)
    expect(invoiceResponse.status).toBe(200)

    const paymentResponse = await api
      .post(`/invoices/${invoiceResponse.body.invoice.id}/payments`)
      .set("Cookie", adminCookie)
      .send({
        amount: invoiceResponse.body.invoice.total_amount,
        payment_date: "2026-08-13T09:00:00.000Z",
      })
    expect(paymentResponse.status).toBe(201)
    expect(paymentResponse.body.invoice.status).toBe("paid")

    const printedResponse = await api
      .post(
        `/order-line-items/${createOrderResponse.body.order.items[0].id}/progress-events`
      )
      .set("Cookie", adminCookie)
      .send({
        stage: "printed",
        quantity: 5,
        event_date: "2026-08-13T10:00:00.000Z",
      })

    expect(printedResponse.status).toBe(201)
    expect(printedResponse.body.totals.total_printed).toBe(5)

    const afterPrintBalancesResponse = await api
      .get("/inventory/balances")
      .query({ item_type: "paper_bowl" })
      .set("Cookie", adminCookie)
    const afterPrintBalance = afterPrintBalancesResponse.body.balances.find(
      (balance: { paper_bowl?: { id: string } }) =>
        balance.paper_bowl?.id === paperBowl.id
    )

    expect(afterPrintBalance).toMatchObject({
      on_hand: 35,
      reserved: 10,
      available: 25,
    })

    const movementsAfterPrint = await db.query.inventoryMovements.findMany({
      where: eq(
        schema.inventoryMovements.orderId,
        createOrderResponse.body.order.id
      ),
      orderBy: (inventoryMovements, { asc }) => [
        asc(inventoryMovements.createdAt),
      ],
    })

    expect(
      movementsAfterPrint.map((movement) => ({
        movementType: movement.movementType,
        quantity: movement.quantity,
      }))
    ).toEqual([
      { movementType: "reserve", quantity: 12 },
      { movementType: "reserve", quantity: 3 },
      { movementType: "consume", quantity: 5 },
    ])
  })

  it("substitutes a partially paid order bundle without changing its invoice snapshot", async () => {
    const api = await getIntegrationRequest()
    const adminCookie = await getAdminSessionCookie()
    const customer = await seedCustomer()
    const sourceCup = await seedCup({ sku: "INT-GREECO-16OZ" })
    const targetCup = await seedCup({ sku: "INT-DABBA-16OZ" })
    const lid = await seedLid({ sku: "INT-FLAT-LID-95MM" })
    const db = await getIntegrationDb()
    const [sourceBundle] = await db
      .insert(schema.productBundles)
      .values({
        name: "Integration Grecoopack cup + flat lid",
        cupId: sourceCup.id,
        lidId: lid.id,
        cupQtyPerSet: 1,
        lidQtyPerSet: 1,
        isActive: true,
      })
      .returning()
    const [targetBundle] = await db
      .insert(schema.productBundles)
      .values({
        name: "Integration Dabba cup + flat lid",
        cupId: targetCup.id,
        lidId: lid.id,
        cupQtyPerSet: 1,
        lidQtyPerSet: 1,
        isActive: true,
      })
      .returning()

    if (!sourceBundle || !targetBundle) {
      throw new Error("Failed to seed bundle substitution fixtures")
    }

    const createOrderResponse = await api
      .post("/orders")
      .set("Cookie", adminCookie)
      .send({
        customer_id: customer.id,
        line_items: [
          {
            item_type: "product_bundle",
            product_bundle_id: sourceBundle.id,
            quantity: 500,
            unit_sell_price: "7.00",
          },
        ],
      })

    expect(createOrderResponse.status).toBe(201)
    const orderId = createOrderResponse.body.order.id as string
    const orderItem = findOrderItem(
      createOrderResponse.body.order.items,
      "product_bundle"
    )
    const invoiceResponse = await api
      .get(`/orders/${orderId}/invoice`)
      .set("Cookie", adminCookie)

    expect(invoiceResponse.status).toBe(200)
    const invoiceId = invoiceResponse.body.invoice.id as string
    const paymentResponse = await api
      .post(`/invoices/${invoiceId}/payments`)
      .set("Cookie", adminCookie)
      .send({
        amount: (
          Number(invoiceResponse.body.invoice.total_amount) - 100
        ).toFixed(2),
        payment_date: "2026-07-31T03:00:00.000Z",
        note: "Paid before operational substitution",
      })

    expect(paymentResponse.status).toBe(201)
    expect(paymentResponse.body.invoice.status).toBe("pending")
    expect(paymentResponse.body.invoice.remaining_balance).toBe("100.00")
    const invoiceBeforeSubstitution = paymentResponse.body.invoice

    const substitutionResponse = await api
      .post(`/order-line-items/${orderItem.id}/bundle-substitution`)
      .set("Cookie", adminCookie)
      .send({
        target_product_bundle_id: targetBundle.id,
        reason: "Use Dabba cup stock for production",
      })

    expect(substitutionResponse.status).toBe(200)
    expect(substitutionResponse.body.order.items[0]).toMatchObject({
      id: orderItem.id,
      description_snapshot: targetBundle.name,
      quantity: 500,
      unit_sell_price: "7.00",
      product_bundle: {
        id: targetBundle.id,
      },
    })
    expect(
      substitutionResponse.body.order.items[0].bundle_substitutions
    ).toHaveLength(1)

    const invoiceAfterResponse = await api
      .get(`/orders/${orderId}/invoice`)
      .set("Cookie", adminCookie)

    expect(invoiceAfterResponse.status).toBe(200)
    expect(invoiceAfterResponse.body.invoice).toEqual(invoiceBeforeSubstitution)

    const movements = await db.query.inventoryMovements.findMany({
      where: eq(schema.inventoryMovements.orderItemId, orderItem.id),
      orderBy: (inventoryMovements, { asc }) => [
        asc(inventoryMovements.createdAt),
      ],
    })

    expect(
      movements.map((movement) => ({
        movementType: movement.movementType,
        itemType: movement.itemType,
        cupId: movement.cupId,
        lidId: movement.lidId,
        quantity: movement.quantity,
      }))
    ).toEqual([
      {
        movementType: "reserve",
        itemType: "cup",
        cupId: sourceCup.id,
        lidId: null,
        quantity: 500,
      },
      {
        movementType: "reserve",
        itemType: "lid",
        cupId: null,
        lidId: lid.id,
        quantity: 500,
      },
      {
        movementType: "release_reservation",
        itemType: "cup",
        cupId: sourceCup.id,
        lidId: null,
        quantity: 500,
      },
      {
        movementType: "release_reservation",
        itemType: "lid",
        cupId: null,
        lidId: lid.id,
        quantity: 500,
      },
      {
        movementType: "reserve",
        itemType: "cup",
        cupId: targetCup.id,
        lidId: null,
        quantity: 500,
      },
      {
        movementType: "reserve",
        itemType: "lid",
        cupId: null,
        lidId: lid.id,
        quantity: 500,
      },
    ])

    const targetCupBalance = await getCupBalance(api, adminCookie, targetCup.id)
    expect(targetCupBalance).toMatchObject({
      on_hand: 0,
      reserved: 500,
      available: -500,
    })

    const substitutions = await db.query.orderItemBundleSubstitutions.findMany({
      where: eq(schema.orderItemBundleSubstitutions.orderItemId, orderItem.id),
    })

    expect(substitutions).toHaveLength(1)
    expect(substitutions[0]).toMatchObject({
      sourceProductBundleId: sourceBundle.id,
      targetProductBundleId: targetBundle.id,
      sourceDescriptionSnapshot: sourceBundle.name,
      targetDescriptionSnapshot: targetBundle.name,
      reason: "Use Dabba cup stock for production",
    })
  })

  it("keeps quote orders out of inventory until the first invoice payment promotes them", async () => {
    const api = await getIntegrationRequest()
    const adminCookie = await getAdminSessionCookie()
    const customer = await seedCustomer()
    const cup = await seedCup()
    const db = await getIntegrationDb()

    await stockIntake(api, adminCookie, {
      itemType: "cup",
      cupId: cup.id,
      quantity: 25,
    })

    const createOrderResponse = await api
      .post("/orders")
      .set("Cookie", adminCookie)
      .send({
        customer_id: customer.id,
        status: "quote",
        notes: "Quotation only",
        line_items: [{ item_type: "cup", cup_id: cup.id, quantity: 10 }],
      })

    expect(createOrderResponse.status).toBe(201)
    expect(createOrderResponse.body.order.status).toBe("quote")

    const orderId = createOrderResponse.body.order.id as string
    const quoteListResponse = await api
      .get("/orders")
      .query({ status: "quote" })
      .set("Cookie", adminCookie)

    expect(quoteListResponse.status).toBe(200)
    expect(
      quoteListResponse.body.orders.some(
        (order: { id: string }) => order.id === orderId
      )
    ).toBe(true)

    const invoiceResponse = await api
      .get(`/orders/${orderId}/invoice`)
      .set("Cookie", adminCookie)

    expect(invoiceResponse.status).toBe(200)
    expect(invoiceResponse.body.invoice.status).toBe("pending")

    const cupBalanceBeforePayment = await getCupBalance(
      api,
      adminCookie,
      cup.id
    )
    expect(cupBalanceBeforePayment).toMatchObject({
      item_type: "cup",
      on_hand: 25,
      reserved: 0,
      available: 25,
    })

    const movementsBeforePayment = await db.query.inventoryMovements.findMany({
      where: eq(schema.inventoryMovements.orderId, orderId),
    })

    expect(movementsBeforePayment).toHaveLength(0)

    const quoteLineItem = findOrderItem(
      createOrderResponse.body.order.items,
      "cup"
    )
    const updateQuoteResponse = await api
      .patch(`/orders/${orderId}`)
      .set("Cookie", adminCookie)
      .send({
        line_items: [
          {
            id: quoteLineItem.id,
            item_type: "cup",
            cup_id: cup.id,
            quantity: 12,
          },
        ],
      })

    expect(updateQuoteResponse.status).toBe(200)
    expect(updateQuoteResponse.body.order.status).toBe("quote")

    const movementsAfterQuoteEdit = await db.query.inventoryMovements.findMany({
      where: eq(schema.inventoryMovements.orderId, orderId),
    })

    expect(movementsAfterQuoteEdit).toHaveLength(0)

    const paymentResponse = await api
      .post(`/invoices/${invoiceResponse.body.invoice.id}/payments`)
      .set("Cookie", adminCookie)
      .send({
        amount: "5.00",
        payment_date: "2026-04-24T08:00:00.000Z",
        note: "Quote deposit",
      })

    expect(paymentResponse.status).toBe(201)
    expect(paymentResponse.body.invoice.status).toBe("pending")
    expect(paymentResponse.body.invoice.paid_amount).toBe("5.00")

    const orderAfterPaymentResponse = await api
      .get(`/orders/${orderId}`)
      .set("Cookie", adminCookie)

    expect(orderAfterPaymentResponse.status).toBe(200)
    expect(orderAfterPaymentResponse.body.order.status).toBe("pending")

    const cupBalanceAfterPayment = await getCupBalance(api, adminCookie, cup.id)
    expect(cupBalanceAfterPayment).toMatchObject({
      item_type: "cup",
      on_hand: 25,
      reserved: 12,
      available: 13,
    })

    const movementsAfterPayment = await db.query.inventoryMovements.findMany({
      where: eq(schema.inventoryMovements.orderId, orderId),
    })

    expect(movementsAfterPayment).toHaveLength(1)
    expect(movementsAfterPayment[0]).toMatchObject({
      itemType: "cup",
      movementType: "reserve",
      quantity: 12,
      orderId,
    })
  })

  it("marks an order ready_for_release when all tracked line items are ready", async () => {
    const api = await getIntegrationRequest()
    const adminCookie = await getAdminSessionCookie()
    const customer = await seedCustomer()
    const cup = await seedCup()

    await stockIntake(api, adminCookie, {
      itemType: "cup",
      cupId: cup.id,
      quantity: 10,
    })

    const createOrderResponse = await api
      .post("/orders")
      .set("Cookie", adminCookie)
      .send({
        customer_id: customer.id,
        line_items: [{ item_type: "cup", cup_id: cup.id, quantity: 4 }],
      })

    expect(createOrderResponse.status).toBe(201)
    expect(createOrderResponse.body.order.status).toBe("pending")

    const orderId = createOrderResponse.body.order.id as string
    const cupLineItem = findOrderItem(
      createOrderResponse.body.order.items,
      "cup"
    )
    const invoiceResponse = await api
      .get(`/orders/${orderId}/invoice`)
      .set("Cookie", adminCookie)

    expect(invoiceResponse.status).toBe(200)

    const paymentResponse = await api
      .post(`/invoices/${invoiceResponse.body.invoice.id}/payments`)
      .set("Cookie", adminCookie)
      .send({
        amount: "1.00",
        payment_date: "2026-04-24T08:00:00.000Z",
      })

    expect(paymentResponse.status).toBe(201)

    await postProgressEvent(api, adminCookie, cupLineItem.id, "printed", 4)
    await postProgressEvent(api, adminCookie, cupLineItem.id, "qa_passed", 4)
    await postProgressEvent(api, adminCookie, cupLineItem.id, "packed", 4)

    const readyResponse = await api
      .post(`/order-line-items/${cupLineItem.id}/progress-events`)
      .set("Cookie", adminCookie)
      .send({
        stage: "ready_for_release",
        quantity: 4,
        release_method: "office_pickup",
        staging_location: "Office shelf A",
        scheduled_release_date: "2026-04-25T00:00:00.000Z",
        event_date: "2026-04-24T09:00:00.000Z",
      })

    expect(readyResponse.status).toBe(201)
    expect(readyResponse.body.order_status).toBe("ready_for_release")
    expect(readyResponse.body.event).toMatchObject({
      release_method: "office_pickup",
      staging_location: "Office shelf A",
      scheduled_release_date: "2026-04-25T00:00:00.000Z",
    })

    const orderAfterReadyResponse = await api
      .get(`/orders/${orderId}`)
      .set("Cookie", adminCookie)

    expect(orderAfterReadyResponse.status).toBe(200)
    expect(orderAfterReadyResponse.body.order.status).toBe("ready_for_release")

    const releasedResponse = await api
      .post(`/order-line-items/${cupLineItem.id}/progress-events`)
      .set("Cookie", adminCookie)
      .send({
        stage: "released",
        quantity: 4,
        release_method: "office_pickup",
        staging_location: "Office shelf A",
        released_to: "Client runner",
        event_date: "2026-04-24T10:00:00.000Z",
      })

    expect(releasedResponse.status).toBe(201)
    expect(releasedResponse.body.order_status).toBe("completed")
  })

  it("allows order creation when tracked items have no available stock and offsets the negative available balance on intake", async () => {
    const api = await getIntegrationRequest()
    const adminCookie = await getAdminSessionCookie()
    const customer = await seedCustomer()
    const cup = await seedCup()
    const lid = await seedLid()
    const nonStockItem = await seedNonStockItem()
    const db = await getIntegrationDb()

    const createOrderResponse = await api
      .post("/orders")
      .set("Cookie", adminCookie)
      .send({
        customer_id: customer.id,
        notes: "Backordered mixed item test",
        line_items: [
          { item_type: "cup", cup_id: cup.id, quantity: 50 },
          { item_type: "lid", lid_id: lid.id, quantity: 50 },
          {
            item_type: "non_stock_item",
            non_stock_item_id: nonStockItem.id,
            quantity: 1,
          },
          {
            item_type: "custom_charge",
            description_snapshot: "Rush fee",
            quantity: 1,
            unit_sell_price: "100.00",
          },
        ],
      })

    expect(createOrderResponse.status).toBe(201)
    expect(createOrderResponse.body.order.status).toBe("pending")

    expect(await getCupBalance(api, adminCookie, cup.id)).toMatchObject({
      item_type: "cup",
      on_hand: 0,
      reserved: 50,
      available: -50,
    })
    expect(await getLidBalance(api, adminCookie, lid.id)).toMatchObject({
      item_type: "lid",
      on_hand: 0,
      reserved: 50,
      available: -50,
    })

    await stockIntake(api, adminCookie, {
      itemType: "cup",
      cupId: cup.id,
      quantity: 50,
    })
    await stockIntake(api, adminCookie, {
      itemType: "lid",
      lidId: lid.id,
      quantity: 50,
    })

    expect(await getCupBalance(api, adminCookie, cup.id)).toMatchObject({
      item_type: "cup",
      on_hand: 50,
      reserved: 50,
      available: 0,
    })
    expect(await getLidBalance(api, adminCookie, lid.id)).toMatchObject({
      item_type: "lid",
      on_hand: 50,
      reserved: 50,
      available: 0,
    })

    const movementsForOrder = await db.query.inventoryMovements.findMany({
      where: eq(
        schema.inventoryMovements.orderId,
        createOrderResponse.body.order.id
      ),
      orderBy: (inventoryMovements, { asc }) => [
        asc(inventoryMovements.createdAt),
      ],
    })

    expect(
      movementsForOrder.map((movement) => ({
        itemType: movement.itemType,
        movementType: movement.movementType,
        quantity: movement.quantity,
      }))
    ).toEqual([
      { itemType: "cup", movementType: "reserve", quantity: 50 },
      { itemType: "lid", movementType: "reserve", quantity: 50 },
    ])
  })

  it("consumes cup stock on printed progress and releases the remainder on cancellation", async () => {
    const api = await getIntegrationRequest()
    const adminCookie = await getAdminSessionCookie()
    const customer = await seedCustomer()
    const cup = await seedCup()
    const db = await getIntegrationDb()

    await stockIntake(api, adminCookie, {
      itemType: "cup",
      cupId: cup.id,
      quantity: 20,
    })

    const createOrderResponse = await api
      .post("/orders")
      .set("Cookie", adminCookie)
      .send({
        customer_id: customer.id,
        line_items: [{ item_type: "cup", cup_id: cup.id, quantity: 10 }],
      })

    expect(createOrderResponse.status).toBe(201)

    const cupLineItem = findOrderItem(
      createOrderResponse.body.order.items,
      "cup"
    )

    const printedResponse = await api
      .post(`/order-line-items/${cupLineItem.id}/progress-events`)
      .set("Cookie", adminCookie)
      .send({
        stage: "printed",
        quantity: 4,
        note: "Printed first batch",
        event_date: new Date("2026-04-24T09:00:00.000Z").toISOString(),
      })

    expect(printedResponse.status).toBe(201)
    expect(printedResponse.body.order_status).toBe("in_progress")
    expect(printedResponse.body.totals).toMatchObject({
      total_printed: 4,
      remaining_balance: 10,
      line_item_status: "printed",
    })

    const balanceAfterPrint = await getCupBalance(api, adminCookie, cup.id)
    expect(balanceAfterPrint).toMatchObject({
      on_hand: 16,
      reserved: 6,
      available: 10,
    })

    const cancelResponse = await api
      .patch(`/orders/${createOrderResponse.body.order.id}/cancel`)
      .set("Cookie", adminCookie)

    expect(cancelResponse.status).toBe(200)
    expect(cancelResponse.body.order.status).toBe("canceled")

    const finalBalance = await getCupBalance(api, adminCookie, cup.id)
    expect(finalBalance).toMatchObject({
      on_hand: 16,
      reserved: 0,
      available: 16,
    })

    const movementsForOrder = await db.query.inventoryMovements.findMany({
      where: eq(
        schema.inventoryMovements.orderId,
        createOrderResponse.body.order.id
      ),
      orderBy: (inventoryMovements, { asc }) => [
        asc(inventoryMovements.createdAt),
      ],
    })

    expect(
      movementsForOrder.map((movement) => ({
        movementType: movement.movementType,
        quantity: movement.quantity,
      }))
    ).toEqual([
      { movementType: "reserve", quantity: 10 },
      { movementType: "consume", quantity: 4 },
      { movementType: "release_reservation", quantity: 6 },
    ])
  })

  it("generates immutable mixed-item invoice snapshots and serves the PDF route", async () => {
    const api = await getIntegrationRequest()
    const adminCookie = await getAdminSessionCookie()
    const customer = await seedCustomer({
      businessName: "Snapshot Customer",
      customerCode: "SNAP-001",
    })
    const cup = await seedCup({
      defaultSellPrice: "15.00",
      costPrice: "8.50",
    })
    const lid = await seedLid({
      defaultSellPrice: "5.00",
      costPrice: "2.50",
    })
    const nonStockItem = await seedNonStockItem({
      name: "Layout Fee",
      defaultSellPrice: "7.50",
      costPrice: "3.00",
    })
    const db = await getIntegrationDb()

    await stockIntake(api, adminCookie, {
      itemType: "cup",
      cupId: cup.id,
      quantity: 10,
    })
    await stockIntake(api, adminCookie, {
      itemType: "lid",
      lidId: lid.id,
      quantity: 10,
    })

    const createOrderResponse = await api
      .post("/orders")
      .set("Cookie", adminCookie)
      .send({
        customer_id: customer.id,
        notes: "Invoice snapshot integration test",
        line_items: [
          { item_type: "cup", cup_id: cup.id, quantity: 2 },
          { item_type: "lid", lid_id: lid.id, quantity: 3 },
          {
            item_type: "non_stock_item",
            non_stock_item_id: nonStockItem.id,
            quantity: 1,
          },
        ],
      })

    expect(createOrderResponse.status).toBe(201)

    const orderId = createOrderResponse.body.order.id as string
    const invoiceAfterCreateResponse = await api
      .get(`/orders/${orderId}/invoice`)
      .set("Cookie", adminCookie)

    expect(invoiceAfterCreateResponse.status).toBe(200)
    expect(invoiceAfterCreateResponse.body.invoice.status).toBe("pending")
    expect(invoiceAfterCreateResponse.body.invoice.subtotal).toBe("52.50")
    expect(
      invoiceAfterCreateResponse.body.invoice.items.map(
        (item: { item_type: string }) => item.item_type
      )
    ).toEqual(["cup", "lid", "non_stock_item"])

    const invoiceId = invoiceAfterCreateResponse.body.invoice.id as string
    const cupLineItem = findOrderItem(
      createOrderResponse.body.order.items,
      "cup"
    )
    const lidLineItem = findOrderItem(
      createOrderResponse.body.order.items,
      "lid"
    )

    await postProgressEvent(api, adminCookie, cupLineItem.id, "printed", 2)
    await postProgressEvent(api, adminCookie, cupLineItem.id, "qa_passed", 2)
    await postProgressEvent(api, adminCookie, cupLineItem.id, "packed", 2)
    await postProgressEvent(
      api,
      adminCookie,
      cupLineItem.id,
      "ready_for_release",
      2
    )
    await postProgressEvent(api, adminCookie, cupLineItem.id, "released", 2)
    await postProgressEvent(api, adminCookie, lidLineItem.id, "packed", 3)
    await postProgressEvent(
      api,
      adminCookie,
      lidLineItem.id,
      "ready_for_release",
      3
    )
    const lidReleasedResponse = await postProgressEvent(
      api,
      adminCookie,
      lidLineItem.id,
      "released",
      3
    )

    expect(lidReleasedResponse.status).toBe(201)
    expect(lidReleasedResponse.body.order_status).toBe("completed")

    const invoiceResponse = await api
      .post(`/orders/${orderId}/invoice`)
      .set("Cookie", adminCookie)

    expect(invoiceResponse.status).toBe(409)
    expect(invoiceResponse.body.error).toBe(
      "Invoice already exists for this order"
    )

    const cupInvoiceItem = invoiceAfterCreateResponse.body.invoice.items.find(
      (item: { item_type: string }) => item.item_type === "cup"
    )
    expect(cupInvoiceItem?.unit_price).toBe("15.00")

    await db
      .update(schema.cups)
      .set({
        defaultSellPrice: "99.00",
      })
      .where(eq(schema.cups.id, cup.id))

    await db
      .update(schema.customers)
      .set({
        businessName: "Changed Customer Name",
      })
      .where(eq(schema.customers.id, customer.id))

    const invoiceDetailResponse = await api
      .get(`/invoices/${invoiceId}`)
      .set("Cookie", adminCookie)

    expect(invoiceDetailResponse.status).toBe(200)
    expect(invoiceDetailResponse.body.invoice.status).toBe("pending")
    expect(invoiceDetailResponse.body.invoice.customer.business_name).toBe(
      "Snapshot Customer"
    )
    expect(
      invoiceDetailResponse.body.invoice.items.find(
        (item: { item_type: string }) => item.item_type === "cup"
      )?.unit_price
    ).toBe("15.00")

    const persistedInvoiceItems = await db.query.invoiceItems.findMany({
      where: eq(schema.invoiceItems.invoiceId, invoiceId),
      orderBy: (invoiceItems, { asc }) => [asc(invoiceItems.createdAt)],
    })

    expect(persistedInvoiceItems.map((item) => item.itemType)).toEqual([
      "cup",
      "lid",
      "non_stock_item",
    ])

    const pdfResponse = await api
      .get(`/invoices/${invoiceId}/pdf`)
      .set("Cookie", adminCookie)

    expect(pdfResponse.status).toBe(200)
    expect(pdfResponse.headers["content-type"]).toContain("application/pdf")
    expect(pdfResponse.headers["content-disposition"]).toContain(
      `${invoiceAfterCreateResponse.body.invoice.invoice_number}.pdf`
    )
    expect(Buffer.isBuffer(pdfResponse.body)).toBe(true)
    expect((pdfResponse.body as Buffer).subarray(0, 4).toString("utf8")).toBe(
      "%PDF"
    )
  })

  it("allows unpaid pending orders to be structurally edited and resyncs the same invoice", async () => {
    const api = await getIntegrationRequest()
    const adminCookie = await getAdminSessionCookie()
    const customer = await seedCustomer()
    const cup = await seedCup({
      sku: "CUP-EDIT-001",
      defaultSellPrice: "15.00",
      costPrice: "7.00",
    })
    const replacementCup = await seedCup({
      sku: "CUP-EDIT-002",
      defaultSellPrice: "18.00",
      costPrice: "9.00",
    })
    const lid = await seedLid({
      sku: "LID-EDIT-001",
      defaultSellPrice: "5.00",
      costPrice: "2.00",
    })
    const nonStockItem = await seedNonStockItem({
      name: "Layout Fee",
      defaultSellPrice: "7.50",
      costPrice: "3.00",
    })
    const db = await getIntegrationDb()

    await stockIntake(api, adminCookie, {
      itemType: "cup",
      cupId: cup.id,
      quantity: 20,
    })
    await stockIntake(api, adminCookie, {
      itemType: "cup",
      cupId: replacementCup.id,
      quantity: 10,
    })
    await stockIntake(api, adminCookie, {
      itemType: "lid",
      lidId: lid.id,
      quantity: 20,
    })

    const createOrderResponse = await api
      .post("/orders")
      .set("Cookie", adminCookie)
      .send({
        customer_id: customer.id,
        notes: "Editable unpaid order",
        line_items: [
          { item_type: "cup", cup_id: cup.id, quantity: 10 },
          { item_type: "lid", lid_id: lid.id, quantity: 8 },
          {
            item_type: "non_stock_item",
            non_stock_item_id: nonStockItem.id,
            quantity: 2,
          },
        ],
      })

    expect(createOrderResponse.status).toBe(201)

    const orderId = createOrderResponse.body.order.id as string
    const existingCupLineItem = findOrderItem(
      createOrderResponse.body.order.items,
      "cup"
    )
    const existingNonStockLineItem = findOrderItem(
      createOrderResponse.body.order.items,
      "non_stock_item"
    )
    const initialInvoiceResponse = await api
      .get(`/orders/${orderId}/invoice`)
      .set("Cookie", adminCookie)

    expect(initialInvoiceResponse.status).toBe(200)
    const initialInvoiceId = initialInvoiceResponse.body.invoice.id as string

    const updateResponse = await api
      .patch(`/orders/${orderId}`)
      .set("Cookie", adminCookie)
      .send({
        customer_id: customer.id,
        notes: "Editable unpaid order updated",
        line_items: [
          {
            id: existingCupLineItem.id,
            item_type: "cup",
            cup_id: cup.id,
            quantity: 6,
          },
          {
            id: existingNonStockLineItem.id,
            item_type: "non_stock_item",
            non_stock_item_id: nonStockItem.id,
            quantity: 5,
          },
          {
            item_type: "cup",
            cup_id: replacementCup.id,
            quantity: 4,
          },
          {
            item_type: "custom_charge",
            description_snapshot: "Rush fee",
            quantity: 1,
            unit_sell_price: "50.00",
          },
        ],
      })

    expect(updateResponse.status).toBe(200)
    expect(updateResponse.body.order.status).toBe("pending")
    expect(updateResponse.body.order.items).toHaveLength(4)

    const invoiceAfterUpdateResponse = await api
      .get(`/orders/${orderId}/invoice`)
      .set("Cookie", adminCookie)

    expect(invoiceAfterUpdateResponse.status).toBe(200)
    expect(invoiceAfterUpdateResponse.body.invoice.id).toBe(initialInvoiceId)
    expect(invoiceAfterUpdateResponse.body.invoice.subtotal).toBe("249.50")
    expect(
      invoiceAfterUpdateResponse.body.invoice.items.map(
        (item: { item_type: string }) => item.item_type
      )
    ).toEqual(
      expect.arrayContaining(["cup", "cup", "non_stock_item", "custom_charge"])
    )

    const invoiceRows = await db.query.invoices.findMany({
      where: eq(schema.invoices.orderId, orderId),
    })

    expect(invoiceRows).toHaveLength(1)

    const originalCupBalance = await getCupBalance(api, adminCookie, cup.id)
    expect(originalCupBalance).toMatchObject({
      on_hand: 20,
      reserved: 6,
      available: 14,
    })

    const replacementCupBalance = await getCupBalance(
      api,
      adminCookie,
      replacementCup.id
    )
    expect(replacementCupBalance).toMatchObject({
      on_hand: 10,
      reserved: 4,
      available: 6,
    })

    const lidBalance = await getLidBalance(api, adminCookie, lid.id)
    expect(lidBalance).toMatchObject({
      on_hand: 20,
      reserved: 0,
      available: 20,
    })
  })

  it("allows same-source quantity updates for unpaid in-progress orders and resyncs the invoice", async () => {
    const api = await getIntegrationRequest()
    const adminCookie = await getAdminSessionCookie()
    const customer = await seedCustomer()
    const cup = await seedCup({
      sku: "CUP-PROGRESS-001",
      defaultSellPrice: "15.00",
      costPrice: "7.00",
    })

    await stockIntake(api, adminCookie, {
      itemType: "cup",
      cupId: cup.id,
      quantity: 30,
    })

    const createOrderResponse = await api
      .post("/orders")
      .set("Cookie", adminCookie)
      .send({
        customer_id: customer.id,
        line_items: [{ item_type: "cup", cup_id: cup.id, quantity: 10 }],
      })

    expect(createOrderResponse.status).toBe(201)

    const orderId = createOrderResponse.body.order.id as string
    const cupLineItem = findOrderItem(
      createOrderResponse.body.order.items,
      "cup"
    )
    const initialInvoiceResponse = await api
      .get(`/orders/${orderId}/invoice`)
      .set("Cookie", adminCookie)

    expect(initialInvoiceResponse.status).toBe(200)

    const printResponse = await api
      .post(`/order-line-items/${cupLineItem.id}/progress-events`)
      .set("Cookie", adminCookie)
      .send({
        stage: "printed",
        quantity: 4,
        note: "Printed first batch",
        event_date: new Date("2026-04-24T09:00:00.000Z").toISOString(),
      })

    expect(printResponse.status).toBe(201)
    expect(printResponse.body.order_status).toBe("in_progress")

    const updateResponse = await api
      .patch(`/orders/${orderId}`)
      .set("Cookie", adminCookie)
      .send({
        line_items: [
          {
            id: cupLineItem.id,
            item_type: "cup",
            cup_id: cup.id,
            quantity: 12,
          },
        ],
      })

    expect(updateResponse.status).toBe(200)
    expect(updateResponse.body.order.status).toBe("in_progress")
    expect(updateResponse.body.order.items[0].quantity).toBe(12)

    const invoiceAfterUpdateResponse = await api
      .get(`/orders/${orderId}/invoice`)
      .set("Cookie", adminCookie)

    expect(invoiceAfterUpdateResponse.status).toBe(200)
    expect(invoiceAfterUpdateResponse.body.invoice.id).toBe(
      initialInvoiceResponse.body.invoice.id
    )
    expect(invoiceAfterUpdateResponse.body.invoice.subtotal).toBe("180.00")
    expect(invoiceAfterUpdateResponse.body.invoice.items[0].quantity).toBe(12)

    const balance = await getCupBalance(api, adminCookie, cup.id)
    expect(balance).toMatchObject({
      on_hand: 26,
      reserved: 8,
      available: 18,
    })
  })

  it("rejects structural edits when the linked invoice has been paid", async () => {
    const api = await getIntegrationRequest()
    const adminCookie = await getAdminSessionCookie()
    const customer = await seedCustomer()
    const cup = await seedCup()
    const db = await getIntegrationDb()

    await stockIntake(api, adminCookie, {
      itemType: "cup",
      cupId: cup.id,
      quantity: 20,
    })

    const createOrderResponse = await api
      .post("/orders")
      .set("Cookie", adminCookie)
      .send({
        customer_id: customer.id,
        line_items: [{ item_type: "cup", cup_id: cup.id, quantity: 10 }],
      })

    expect(createOrderResponse.status).toBe(201)

    const orderId = createOrderResponse.body.order.id as string
    const cupLineItem = findOrderItem(
      createOrderResponse.body.order.items,
      "cup"
    )

    await db
      .update(schema.invoices)
      .set({ status: "paid" })
      .where(eq(schema.invoices.orderId, orderId))

    const updateResponse = await api
      .patch(`/orders/${orderId}`)
      .set("Cookie", adminCookie)
      .send({
        line_items: [
          {
            id: cupLineItem.id,
            item_type: "cup",
            cup_id: cup.id,
            quantity: 8,
          },
        ],
      })

    expect(updateResponse.status).toBe(409)
    expect(updateResponse.body.error).toBe(
      "Invoice is locked because it has been paid"
    )
  })

  it("rejects structural edits when the linked invoice has any recorded payment", async () => {
    const api = await getIntegrationRequest()
    const adminCookie = await getAdminSessionCookie()
    const customer = await seedCustomer()
    const cup = await seedCup()

    await stockIntake(api, adminCookie, {
      itemType: "cup",
      cupId: cup.id,
      quantity: 20,
    })

    const createOrderResponse = await api
      .post("/orders")
      .set("Cookie", adminCookie)
      .send({
        customer_id: customer.id,
        line_items: [{ item_type: "cup", cup_id: cup.id, quantity: 10 }],
      })

    expect(createOrderResponse.status).toBe(201)

    const orderId = createOrderResponse.body.order.id as string
    const cupLineItem = findOrderItem(
      createOrderResponse.body.order.items,
      "cup"
    )
    const invoiceResponse = await api
      .get(`/orders/${orderId}/invoice`)
      .set("Cookie", adminCookie)

    expect(invoiceResponse.status).toBe(200)

    const invoiceId = invoiceResponse.body.invoice.id as string
    const paymentResponse = await api
      .post(`/invoices/${invoiceId}/payments`)
      .set("Cookie", adminCookie)
      .send({
        amount: "10.00",
        payment_date: "2026-04-24T08:00:00.000Z",
        note: "Deposit received",
      })

    expect(paymentResponse.status).toBe(201)
    expect(paymentResponse.body.invoice.status).toBe("pending")
    expect(paymentResponse.body.invoice.paid_amount).toBe("10.00")

    const updateResponse = await api
      .patch(`/orders/${orderId}`)
      .set("Cookie", adminCookie)
      .send({
        line_items: [
          {
            id: cupLineItem.id,
            item_type: "cup",
            cup_id: cup.id,
            quantity: 8,
          },
        ],
      })

    expect(updateResponse.status).toBe(409)
    expect(updateResponse.body.error).toBe(
      "Invoice is locked because payments have already been recorded"
    )
  })

  it("reflects persisted payment history and settlement state in invoice detail", async () => {
    const api = await getIntegrationRequest()
    const adminCookie = await getAdminSessionCookie()
    const customer = await seedCustomer({
      businessName: "Payment Detail Customer",
    })
    const nonStockItem = await seedNonStockItem({
      name: "Payment Detail Fee",
      defaultSellPrice: "12.00",
      costPrice: "4.00",
    })

    const createOrderResponse = await api
      .post("/orders")
      .set("Cookie", adminCookie)
      .send({
        customer_id: customer.id,
        line_items: [
          {
            item_type: "non_stock_item",
            non_stock_item_id: nonStockItem.id,
            quantity: 2,
          },
        ],
      })

    expect(createOrderResponse.status).toBe(201)

    const orderId = createOrderResponse.body.order.id as string
    const invoiceResponse = await api
      .get(`/orders/${orderId}/invoice`)
      .set("Cookie", adminCookie)

    expect(invoiceResponse.status).toBe(200)

    const invoiceId = invoiceResponse.body.invoice.id as string

    const partialPaymentResponse = await api
      .post(`/invoices/${invoiceId}/payments`)
      .set("Cookie", adminCookie)
      .send({
        amount: "10.00",
        payment_date: "2026-04-24T08:00:00.000Z",
        note: "Initial deposit",
      })

    expect(partialPaymentResponse.status).toBe(201)
    expect(partialPaymentResponse.body.invoice.status).toBe("pending")
    expect(partialPaymentResponse.body.invoice.paid_amount).toBe("10.00")
    expect(partialPaymentResponse.body.invoice.remaining_balance).toBe("14.00")

    const settlementResponse = await api
      .post(`/invoices/${invoiceId}/payments`)
      .set("Cookie", adminCookie)
      .send({
        amount: "14.00",
        payment_date: "2026-04-25T08:00:00.000Z",
        note: "Remaining balance",
      })

    expect(settlementResponse.status).toBe(201)
    expect(settlementResponse.body.invoice.status).toBe("paid")
    expect(settlementResponse.body.invoice.paid_amount).toBe("24.00")
    expect(settlementResponse.body.invoice.remaining_balance).toBe("0.00")

    const invoiceDetailResponse = await api
      .get(`/invoices/${invoiceId}`)
      .set("Cookie", adminCookie)

    expect(invoiceDetailResponse.status).toBe(200)
    expect(invoiceDetailResponse.body.invoice.total_amount).toBe("24.00")
    expect(invoiceDetailResponse.body.invoice.paid_amount).toBe("24.00")
    expect(invoiceDetailResponse.body.invoice.remaining_balance).toBe("0.00")
    expect(invoiceDetailResponse.body.invoice.status).toBe("paid")
    expect(invoiceDetailResponse.body.invoice.payments).toHaveLength(2)
    expect(invoiceDetailResponse.body.invoice.payments[0]).toMatchObject({
      amount: "14.00",
      note: "Remaining balance",
    })
    expect(
      invoiceDetailResponse.body.invoice.payments[0]?.created_by?.email
    ).toContain("@")
    expect(invoiceDetailResponse.body.invoice.payments[1]).toMatchObject({
      amount: "10.00",
      note: "Initial deposit",
    })
    expect(
      invoiceDetailResponse.body.invoice.payments[1]?.created_by?.email
    ).toContain("@")
  })

  it("rejects voiding invoices after payment activity has started", async () => {
    const api = await getIntegrationRequest()
    const adminCookie = await getAdminSessionCookie()
    const customer = await seedCustomer({
      businessName: "Void Guard Customer",
    })
    const nonStockItem = await seedNonStockItem({
      name: "Void Guard Fee",
      defaultSellPrice: "12.00",
      costPrice: "4.00",
    })

    const createOrderResponse = await api
      .post("/orders")
      .set("Cookie", adminCookie)
      .send({
        customer_id: customer.id,
        line_items: [
          {
            item_type: "non_stock_item",
            non_stock_item_id: nonStockItem.id,
            quantity: 1,
          },
        ],
      })

    expect(createOrderResponse.status).toBe(201)

    const orderId = createOrderResponse.body.order.id as string
    const invoiceResponse = await api
      .get(`/orders/${orderId}/invoice`)
      .set("Cookie", adminCookie)

    expect(invoiceResponse.status).toBe(200)

    const invoiceId = invoiceResponse.body.invoice.id as string
    const paymentResponse = await api
      .post(`/invoices/${invoiceId}/payments`)
      .set("Cookie", adminCookie)
      .send({
        amount: "1.00",
        payment_date: "2026-04-24T08:00:00.000Z",
        note: "Deposit received",
      })

    expect(paymentResponse.status).toBe(201)

    const voidResponse = await api
      .post(`/invoices/${invoiceId}/void`)
      .set("Cookie", adminCookie)

    expect(voidResponse.status).toBe(409)
    expect(voidResponse.body.error).toBe(
      "Invoices with recorded payments cannot be voided"
    )
  })

  it("rejects voiding invoices while the linked order is still active", async () => {
    const api = await getIntegrationRequest()
    const adminCookie = await getAdminSessionCookie()
    const customer = await seedCustomer({
      businessName: "Void Order Gate Customer",
    })
    const nonStockItem = await seedNonStockItem({
      name: "Void Order Gate Fee",
      defaultSellPrice: "12.00",
      costPrice: "4.00",
    })

    const createOrderResponse = await api
      .post("/orders")
      .set("Cookie", adminCookie)
      .send({
        customer_id: customer.id,
        line_items: [
          {
            item_type: "non_stock_item",
            non_stock_item_id: nonStockItem.id,
            quantity: 1,
          },
        ],
      })

    expect(createOrderResponse.status).toBe(201)

    const orderId = createOrderResponse.body.order.id as string
    const invoiceResponse = await api
      .get(`/orders/${orderId}/invoice`)
      .set("Cookie", adminCookie)

    expect(invoiceResponse.status).toBe(200)

    const invoiceId = invoiceResponse.body.invoice.id as string
    const voidResponse = await api
      .post(`/invoices/${invoiceId}/void`)
      .set("Cookie", adminCookie)

    expect(voidResponse.status).toBe(409)
    expect(voidResponse.body.error).toBe(
      "Cancel the linked order before voiding this invoice"
    )
  })

  it("allows voiding an unpaid invoice after the linked order is canceled", async () => {
    const api = await getIntegrationRequest()
    const adminCookie = await getAdminSessionCookie()
    const customer = await seedCustomer({
      businessName: "Void After Cancel Customer",
    })
    const nonStockItem = await seedNonStockItem({
      name: "Void After Cancel Fee",
      defaultSellPrice: "12.00",
      costPrice: "4.00",
    })

    const createOrderResponse = await api
      .post("/orders")
      .set("Cookie", adminCookie)
      .send({
        customer_id: customer.id,
        line_items: [
          {
            item_type: "non_stock_item",
            non_stock_item_id: nonStockItem.id,
            quantity: 1,
          },
        ],
      })

    expect(createOrderResponse.status).toBe(201)

    const orderId = createOrderResponse.body.order.id as string
    const invoiceResponse = await api
      .get(`/orders/${orderId}/invoice`)
      .set("Cookie", adminCookie)

    expect(invoiceResponse.status).toBe(200)

    const invoiceId = invoiceResponse.body.invoice.id as string

    const cancelResponse = await api
      .patch(`/orders/${orderId}/cancel`)
      .set("Cookie", adminCookie)

    expect(cancelResponse.status).toBe(200)
    expect(cancelResponse.body.order.status).toBe("canceled")

    const invoiceBeforeVoid = await api
      .get(`/invoices/${invoiceId}`)
      .set("Cookie", adminCookie)

    expect(invoiceBeforeVoid.status).toBe(200)
    expect(invoiceBeforeVoid.body.invoice.status).toBe("pending")

    const voidResponse = await api
      .post(`/invoices/${invoiceId}/void`)
      .set("Cookie", adminCookie)

    expect(voidResponse.status).toBe(200)
    expect(voidResponse.body.invoice.status).toBe("void")
  })

  it("does not expose an invoice structural edit route", async () => {
    const api = await getIntegrationRequest()
    const adminCookie = await getAdminSessionCookie()
    const customer = await seedCustomer()
    const nonStockItem = await seedNonStockItem({
      name: "Invoice Patch Guard",
      defaultSellPrice: "12.00",
      costPrice: "4.00",
    })

    const createOrderResponse = await api
      .post("/orders")
      .set("Cookie", adminCookie)
      .send({
        customer_id: customer.id,
        line_items: [
          {
            item_type: "non_stock_item",
            non_stock_item_id: nonStockItem.id,
            quantity: 2,
          },
        ],
      })

    expect(createOrderResponse.status).toBe(201)

    const orderId = createOrderResponse.body.order.id as string
    const invoiceResponse = await api
      .get(`/orders/${orderId}/invoice`)
      .set("Cookie", adminCookie)

    expect(invoiceResponse.status).toBe(200)

    const invoiceId = invoiceResponse.body.invoice.id as string
    const patchResponse = await api
      .patch(`/invoices/${invoiceId}`)
      .set("Cookie", adminCookie)
      .send({
        subtotal: "1.00",
        items: [],
      })

    expect(patchResponse.status).toBe(404)

    const invoiceDetailResponse = await api
      .get(`/invoices/${invoiceId}`)
      .set("Cookie", adminCookie)

    expect(invoiceDetailResponse.status).toBe(200)
    expect(invoiceDetailResponse.body.invoice.subtotal).toBe("24.00")
    expect(invoiceDetailResponse.body.invoice.items).toHaveLength(1)
  })

  it("keeps custom_charge out of inventory movements and product-oriented reports", async () => {
    const api = await getIntegrationRequest()
    const adminCookie = await getAdminSessionCookie()
    const customer = await seedCustomer()
    const cup = await seedCup({
      defaultSellPrice: "15.00",
      costPrice: "8.50",
    })
    const db = await getIntegrationDb()

    await stockIntake(api, adminCookie, {
      itemType: "cup",
      cupId: cup.id,
      quantity: 20,
    })

    const createOrderResponse = await api
      .post("/orders")
      .set("Cookie", adminCookie)
      .send({
        customer_id: customer.id,
        notes: "Custom charge reporting isolation test",
        line_items: [
          { item_type: "cup", cup_id: cup.id, quantity: 2 },
          {
            item_type: "custom_charge",
            description_snapshot: "Rush fee",
            quantity: 1,
            unit_sell_price: "500.00",
            unit_cost_price: "120.00",
          },
        ],
      })

    expect(createOrderResponse.status).toBe(201)
    expect(
      createOrderResponse.body.order.items.map(
        (item: { item_type: string }) => item.item_type
      )
    ).toEqual(["cup", "custom_charge"])

    const movementsForOrder = await db.query.inventoryMovements.findMany({
      where: eq(
        schema.inventoryMovements.orderId,
        createOrderResponse.body.order.id
      ),
      orderBy: (inventoryMovements, { asc }) => [
        asc(inventoryMovements.createdAt),
      ],
    })

    expect(movementsForOrder).toHaveLength(1)
    expect(movementsForOrder[0]).toMatchObject({
      itemType: "cup",
      movementType: "reserve",
      quantity: 2,
    })

    const cupLineItem = findOrderItem(
      createOrderResponse.body.order.items,
      "cup"
    )

    await payOrderInvoiceInFull(
      api,
      adminCookie,
      createOrderResponse.body.order.id
    )

    await postProgressEvent(api, adminCookie, cupLineItem.id, "printed", 2)
    await postProgressEvent(api, adminCookie, cupLineItem.id, "qa_passed", 2)
    await postProgressEvent(api, adminCookie, cupLineItem.id, "packed", 2)
    await postProgressEvent(
      api,
      adminCookie,
      cupLineItem.id,
      "ready_for_release",
      2
    )
    const releasedResponse = await postProgressEvent(
      api,
      adminCookie,
      cupLineItem.id,
      "released",
      2
    )

    expect(releasedResponse.status).toBe(201)
    expect(releasedResponse.body.order_status).toBe("partial_released")

    const customChargeLineItem = findOrderItem(
      createOrderResponse.body.order.items,
      "custom_charge"
    )

    for (const stage of [
      "printed",
      "qa_passed",
      "packed",
      "ready_for_release",
    ] as const) {
      const stageResponse = await postProgressEvent(
        api,
        adminCookie,
        customChargeLineItem.id,
        stage,
        1
      )

      expect(stageResponse.status).toBe(201)
    }

    const customChargeReleasedResponse = await postProgressEvent(
      api,
      adminCookie,
      customChargeLineItem.id,
      "released",
      1
    )

    expect(customChargeReleasedResponse.status).toBe(201)
    expect(customChargeReleasedResponse.body.order_status).toBe("completed")

    expect(
      await db.query.inventoryMovements.findMany({
        where: and(
          eq(
            schema.inventoryMovements.orderId,
            createOrderResponse.body.order.id
          ),
          eq(schema.inventoryMovements.orderItemId, customChargeLineItem.id)
        ),
      })
    ).toHaveLength(0)

    const cupUsageResponse = await api
      .get("/reports/cup-usage")
      .set("Cookie", adminCookie)

    expect(cupUsageResponse.status).toBe(200)
    expect(cupUsageResponse.body.report.total_consumed_quantity).toBe(2)
    expect(cupUsageResponse.body.report.items).toHaveLength(1)
    expect(cupUsageResponse.body.report.items[0]).toMatchObject({
      cup: {
        id: cup.id,
        sku: cup.sku,
      },
      consumed_quantity: 2,
    })

    const salesCostResponse = await api
      .get("/reports/sales-cost-visibility")
      .set("Cookie", adminCookie)

    expect(salesCostResponse.status).toBe(200)
    expect(salesCostResponse.body.report.totals).toMatchObject({
      released_quantity: 2,
      sell_total: "30.00",
      cost_total: "17.00",
      gross_profit: "13.00",
    })
    expect(salesCostResponse.body.report.items).toHaveLength(1)
    expect(salesCostResponse.body.report.items[0]).toMatchObject({
      cup: {
        id: cup.id,
        sku: cup.sku,
      },
      released_quantity: 2,
      sell_total: "30.00",
      cost_total: "17.00",
      gross_profit: "13.00",
    })
  })

  it("keeps custom_charge-only orders pending and tracks them through fulfillment", async () => {
    const api = await getIntegrationRequest()
    const adminCookie = await getAdminSessionCookie()
    const customer = await seedCustomer()

    const createOrderResponse = await api
      .post("/orders")
      .set("Cookie", adminCookie)
      .send({
        customer_id: customer.id,
        line_items: [
          {
            item_type: "custom_charge",
            description_snapshot: "Rush fee",
            quantity: 1,
            unit_sell_price: "500.00",
          },
        ],
      })

    expect(createOrderResponse.status).toBe(201)
    expect(createOrderResponse.body.order.status).toBe("pending")

    const customChargeLineItem = findOrderItem(
      createOrderResponse.body.order.items,
      "custom_charge"
    )

    const unpaidResponse = await postProgressEvent(
      api,
      adminCookie,
      customChargeLineItem.id,
      "printed",
      1
    )

    expect(unpaidResponse.status).not.toBe(201)

    await payOrderInvoiceInFull(
      api,
      adminCookie,
      createOrderResponse.body.order.id
    )

    const overrunResponse = await postProgressEvent(
      api,
      adminCookie,
      customChargeLineItem.id,
      "printed",
      2
    )

    expect(overrunResponse.status).toBe(409)

    const printedResponse = await postProgressEvent(
      api,
      adminCookie,
      customChargeLineItem.id,
      "printed",
      1
    )

    expect(printedResponse.status).toBe(201)
    expect(printedResponse.body.order_status).toBe("in_progress")

    await postProgressEvent(
      api,
      adminCookie,
      customChargeLineItem.id,
      "qa_passed",
      1
    )
    await postProgressEvent(api, adminCookie, customChargeLineItem.id, "packed", 1)
    await postProgressEvent(
      api,
      adminCookie,
      customChargeLineItem.id,
      "ready_for_release",
      1
    )

    const releasedResponse = await postProgressEvent(
      api,
      adminCookie,
      customChargeLineItem.id,
      "released",
      1
    )

    expect(releasedResponse.status).toBe(201)
    expect(releasedResponse.body.order_status).toBe("completed")
  })
})

async function stockIntake(
  api: Awaited<ReturnType<typeof getIntegrationRequest>>,
  adminCookie: string[],
  input:
    | { itemType: "cup"; cupId: string; quantity: number }
    | { itemType: "lid"; lidId: string; quantity: number }
) {
  const response = await api
    .post("/inventory/stock-intake")
    .set("Cookie", adminCookie)
    .send({
      ...input,
      note: "Integration stock intake",
      reference: "INT-STOCK",
    })

  expect(response.status).toBe(201)
}

async function getCupBalance(
  api: Awaited<ReturnType<typeof getIntegrationRequest>>,
  adminCookie: string[],
  cupId: string
) {
  const response = await api
    .get(`/inventory/balances/${cupId}`)
    .set("Cookie", adminCookie)

  expect(response.status).toBe(200)

  return response.body.balance
}

async function getLidBalance(
  api: Awaited<ReturnType<typeof getIntegrationRequest>>,
  adminCookie: string[],
  lidId: string
) {
  const response = await api
    .get("/inventory/balances")
    .query({ item_type: "lid" })
    .set("Cookie", adminCookie)

  expect(response.status).toBe(200)

  const balance = response.body.balances.find(
    (item: { item_type: string; lid: { id: string } | null }) =>
      item.item_type === "lid" && item.lid?.id === lidId
  )

  if (!balance) {
    throw new Error(`Expected lid balance for ${lidId}`)
  }

  return balance
}

function findOrderItem(
  items: Array<{ id: string; item_type: string }>,
  itemType:
    | "cup"
    | "lid"
    | "non_stock_item"
    | "custom_charge"
    | "product_bundle"
) {
  const item = items.find((entry) => entry.item_type === itemType)

  if (!item) {
    throw new Error(`Expected ${itemType} order item`)
  }

  return item
}

async function payOrderInvoiceInFull(
  api: Awaited<ReturnType<typeof getIntegrationRequest>>,
  adminCookie: string[],
  orderId: string
) {
  const invoiceResponse = await api
    .get(`/orders/${orderId}/invoice`)
    .set("Cookie", adminCookie)

  expect(invoiceResponse.status).toBe(200)

  const paymentResponse = await api
    .post(`/invoices/${invoiceResponse.body.invoice.id}/payments`)
    .set("Cookie", adminCookie)
    .send({
      amount: invoiceResponse.body.invoice.total_amount,
      payment_date: "2026-04-24T03:00:00.000Z",
      note: "Integration payment before fulfillment",
    })

  expect(paymentResponse.status).toBe(201)
}

async function postProgressEvent(
  api: Awaited<ReturnType<typeof getIntegrationRequest>>,
  adminCookie: string[],
  orderLineItemId: string,
  stage: "printed" | "qa_passed" | "packed" | "ready_for_release" | "released",
  quantity: number
) {
  return api
    .post(`/order-line-items/${orderLineItemId}/progress-events`)
    .set("Cookie", adminCookie)
    .send({
      stage,
      quantity,
      release_method: stage === "released" ? "office_pickup" : undefined,
      staging_location: stage === "released" ? "Office" : undefined,
      event_date: new Date("2026-04-24T09:00:00.000Z").toISOString(),
    })
}
