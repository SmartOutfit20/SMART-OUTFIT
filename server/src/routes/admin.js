import {Router} from 'express'
import mongoose from 'mongoose'
import bcrypt from 'bcryptjs'
import {requireAuth,requirePermission} from '../middleware/auth.js'
import {getRolePermissions} from '../config/permissions.js'
import {calculateRefundPlan,buildRefundCompareAndSetFilter,getReturnRefundableAmount} from '../services/refundRules.js'
import {normalizeReturnReview,buildReturnReviewCompareAndSetFilter,buildReturnReviewUpdate,normalizeReturnRestockIndexes,calculateReturnProgress} from '../services/returnRules.js'
import {isOrderStatusTransitionAllowed,getOrderStatusTransitionMessage} from '../services/orderStatusRules.js'
import {getPaymentStatusAfterDelivery,buildDeliveryStatusCompareAndSetFilter,buildDeliveryStatusUpdate} from '../services/paymentStatusRules.js'
import {User,Order,SupportTicket,Setting,Product,Review,VisitorDaily,ActivityLog} from '../models/index.js'
const router=Router()
const routeError=(message,status=400)=>Object.assign(new Error(message),{status})
router.use(requireAuth)

async function recordAdminActivity(req,action,resource,resourceId='',metadata={}) {
 try {
  await ActivityLog.create({actor:req.user?.sub,action,resource,resourceId:String(resourceId||''),ip:String(req.ip||'').slice(0,80),metadata})
 } catch(error) {
  console.error('Admin activity log could not be saved:',error.message)
 }
}
router.get('/product-reviews',requirePermission('products.read'),async(req,res,next)=>{try{const filter=req.query.status==='approved'?{isApproved:true}:req.query.status==='pending'?{isApproved:false}:{};const reviews=await Review.find(filter).populate('product','name images slug').populate('customer','name email').sort({createdAt:-1}).limit(500).lean();res.json(reviews)}catch(e){next(e)}})
router.patch('/product-reviews/:id',requirePermission('products.write'),async(req,res,next)=>{try{if(typeof req.body.isApproved!=='boolean')return res.status(400).json({message:'Choose whether to approve or hide this review.'});const review=await Review.findByIdAndUpdate(req.params.id,{$set:{isApproved:req.body.isApproved}},{new:true}).populate('product','name images slug').populate('customer','name email').lean();if(!review)return res.status(404).json({message:'Review not found'});await recordAdminActivity(req,review.isApproved?'product_review.approved':'product_review.hidden','product_review',review._id,{rating:review.rating,product:review.product?.name});res.json(review)}catch(e){next(e)}})
router.delete('/product-reviews/:id',requirePermission('products.write'),async(req,res,next)=>{try{const review=await Review.findByIdAndDelete(req.params.id);if(!review)return res.status(404).json({message:'Review not found'});await recordAdminActivity(req,'product_review.deleted','product_review',review._id,{rating:review.rating});res.json({success:true})}catch(e){next(e)}})
router.get('/customers',requirePermission('customers.read'),async(req,res,next)=>{try{const users=await User.find({role:'customer'}).select('name email phone profileImage isActive createdAt').sort({createdAt:-1}).limit(500).lean();res.json(users)}catch(e){next(e)}})
router.patch('/customers/:id/status',requirePermission('customers.manage'),async(req,res,next)=>{try{const user=await User.findOneAndUpdate({_id:req.params.id,role:'customer'},{$set:{isActive:!!req.body.isActive}},{new:true}).select('name email phone isActive');if(!user)return res.status(404).json({message:'Customer not found'});res.json(user);await recordAdminActivity(req,'customer.status.updated','customer',user._id,{isActive:user.isActive})}catch(e){next(e)}})
router.patch('/customers/:id/role',requirePermission('staff.manage'),async(req,res,next)=>{try{const role=String(req.body.role||'');if(!['admin','support','editor','viewer','customer'].includes(role))return res.status(400).json({message:'Invalid role'});const user=await User.findById(req.params.id);if(!user||user.role==='super_admin')return res.status(404).json({message:'User not found or protected'});user.role=role;await user.save();res.json({id:user._id,name:user.name,role:user.role});await recordAdminActivity(req,'staff.role.updated','user',user._id,{role:user.role})}catch(e){next(e)}})
router.get('/analytics',requirePermission('analytics.read'),async(req,res,next)=>{try{const days=Math.min(90,Math.max(7,Number(req.query.days)||30));const start=new Date();start.setUTCHours(0,0,0,0);start.setUTCDate(start.getUTCDate()-days+1);const [daily,totalPageViews,totalVisitors]=await Promise.all([VisitorDaily.aggregate([{$match:{day:{$gte:start}}},{$group:{_id:'$day',visitors:{$sum:1},pageViews:{$sum:'$pageViews'}}},{$sort:{_id:1}}]),VisitorDaily.aggregate([{$group:{_id:null,total:{$sum:'$pageViews'}}}]),VisitorDaily.distinct('visitorHash')]);res.json({days,totalVisitors:totalVisitors.length,totalPageViews:totalPageViews[0]?.total||0,daily:daily.map(x=>({date:x._id.toISOString().slice(0,10),visitors:x.visitors,pageViews:x.pageViews}))})}catch(e){next(e)}})
router.get('/reports',requirePermission('reports.read'),async(req,res,next)=>{try{const [orders,customers,products,recentOrders]=await Promise.all([Order.find().select('total status createdAt').lean(),User.countDocuments({role:'customer'}),Product.countDocuments(),Order.find().sort({createdAt:-1}).limit(6).select('orderNumber customer items total status paymentMethod paymentStatus createdAt deliveryAddress.name').populate('customer','name').lean()]);const revenue=orders.filter(x=>x.status==='delivered').reduce((n,x)=>n+Number(x.total||0),0);const byStatus=orders.reduce((a,x)=>(a[x.status]=(a[x.status]||0)+1,a),{});res.json({orders:orders.length,customers,products,revenue,byStatus,recentOrders})}catch(e){next(e)}})
router.get('/support',requirePermission('support.read'),async(req,res,next)=>{try{res.json(await SupportTicket.find().sort({createdAt:-1}).limit(300).lean())}catch(e){next(e)}})
router.patch('/support/:id',requirePermission('support.manage'),async(req,res,next)=>{try{if(!['open','in_progress','closed'].includes(req.body.status))return res.status(400).json({message:'Invalid support status'});const item=await SupportTicket.findByIdAndUpdate(req.params.id,{$set:{status:req.body.status}},{new:true});if(!item)return res.status(404).json({message:'Ticket not found'});res.json(item);await recordAdminActivity(req,'support.status.updated','support_ticket',item._id,{status:item.status})}catch(e){next(e)}})
router.get('/delivery',requirePermission('delivery.read'),async(req,res,next)=>{try{res.json(await Order.find({status:{$in:['confirmed','processing','shipped','delivered']}}).populate('customer','name phone').sort({createdAt:-1}).limit(300).lean())}catch(e){next(e)}})
router.patch('/delivery/:id',requirePermission('delivery.manage'),async(req,res,next)=>{try{
 const order=await Order.findById(req.params.id)
 if(!order)return res.status(404).json({message:'Order not found'})
 const requestedStatus=req.body.status===undefined?undefined:String(req.body.status||'')
 if(requestedStatus){
  if(!['confirmed','processing','shipped','delivered'].includes(requestedStatus))return res.status(400).json({message:'Invalid delivery status. Cancel orders from the Orders workspace so stock and coupon usage are restored.'})
  if(order.paymentStatus==='pending')return res.status(409).json({message:'Verify the advance delivery payment before confirming or dispatching this order.'})
  if(order.status!==requestedStatus&&!isOrderStatusTransitionAllowed(order.status,requestedStatus,order.paymentStatus))return res.status(409).json({message:getOrderStatusTransitionMessage(order.status,requestedStatus)})
 }
 const update=buildDeliveryStatusUpdate(order,{
  status:requestedStatus,
  courier:req.body.courier===undefined?undefined:String(req.body.courier),
  trackingNumber:req.body.trackingNumber===undefined?undefined:String(req.body.trackingNumber),
  now:new Date()
 })
 if(!Object.keys(update.$set||{}).length&&!update.$push)return res.json(order)
 const updated=await Order.findOneAndUpdate(
  buildDeliveryStatusCompareAndSetFilter(order),
  update,
  {new:true,runValidators:true}
 )
 if(!updated)return res.status(409).json({message:'This order was updated by another staff member. Refresh the delivery record before continuing.'})
 res.json(updated)
 await recordAdminActivity(req,'delivery.updated','order',updated._id,{courier:updated.courier,status:updated.status,trackingNumberChanged:req.body.trackingNumber!==undefined})
}catch(e){next(e)}})
const STAFF_ROLES=['admin','support','editor','viewer']
const STAFF_PERMISSIONS=[
 'products.read','products.write','inventory.read','inventory.write',
 'categories.read','categories.write','coupons.read','coupons.write',
 'orders.read','orders.update','orders.verify_payment',
 'customers.read','customers.manage',
 'marketing.read','marketing.manage',
 'settings.read','settings.manage',
 'reports.read','analytics.read',
 'support.read','support.manage','delivery.read','delivery.manage','returns.read','returns.manage'
]
router.get('/roles',requirePermission('roles.read'),async(req,res,next)=>{try{
 const staff=await User.find({role:{$in:STAFF_ROLES}}).select('name email phone role permissions isActive createdAt').sort({createdAt:-1}).lean()
 res.json(staff.map(user=>({...user,permissions:Array.isArray(user.permissions)?user.permissions:getRolePermissions(user.role)})))
}catch(e){next(e)}})
router.post('/roles',requirePermission('staff.manage'),async(req,res,next)=>{try{
 const name=String(req.body.name||'').trim(),email=String(req.body.email||'').trim().toLowerCase(),phone=String(req.body.phone||'').trim(),password=String(req.body.password||''),role=String(req.body.role||'viewer')
 if(name.length<2||name.length>80)return res.status(400).json({message:'Staff name must be 2–80 characters'})
 if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))return res.status(400).json({message:'Enter a valid staff email address'})
 if(password.length<10||password.length>128)return res.status(400).json({message:'Staff password must be 10–128 characters'})
 if(!STAFF_ROLES.includes(role))return res.status(400).json({message:'Select a valid staff role'})
 if(phone&&!/^01[3-9]\d{8}$/.test(phone))return res.status(400).json({message:'Enter a valid Bangladesh mobile number'})
 const exists=await User.findOne({$or:[{email},...(phone?[{phone}]:[])]})
 if(exists)return res.status(409).json({message:'An account already exists with this email or phone number'})
 const user=await User.create({name,email,phone:phone||undefined,passwordHash:await bcrypt.hash(password,12),role,isActive:true})
 await recordAdminActivity(req,'staff.created','user',user._id,{role})
 res.status(201).json({id:user._id,name:user.name,email:user.email,phone:user.phone,role:user.role,isActive:user.isActive,permissions:getRolePermissions(role)})
}catch(e){next(e)}})
router.patch('/roles/:id/role',requirePermission('staff.manage'),async(req,res,next)=>{try{
 const role=String(req.body.role||'')
 if(!STAFF_ROLES.includes(role))return res.status(400).json({message:'Invalid staff role'})
 const user=await User.findOne({_id:req.params.id,role:{$in:STAFF_ROLES}})
 if(!user)return res.status(404).json({message:'Staff member not found'})
 const previousRole=user.role;user.role=role;user.permissions=undefined;await user.save()
 const result={id:user._id,name:user.name,email:user.email,role:user.role,permissions:getRolePermissions(role)}
 await recordAdminActivity(req,'staff.role.updated','user',user._id,{previousRole,role})
 res.json(result)
}catch(e){next(e)}})
router.patch('/roles/:id/permissions',requirePermission('staff.manage'),async(req,res,next)=>{try{
 if(!Array.isArray(req.body.permissions))return res.status(400).json({message:'Permissions must be a list'})
 const permissions=[...new Set(req.body.permissions.map(x=>String(x)))];
 if(permissions.some(x=>!STAFF_PERMISSIONS.includes(x)))return res.status(400).json({message:'One or more permissions are not supported'})
 const user=await User.findOne({_id:req.params.id,role:{$in:STAFF_ROLES}})
 if(!user)return res.status(404).json({message:'Staff member not found'})
 user.permissions=permissions;await user.save()
 await recordAdminActivity(req,'staff.permissions.updated','user',user._id,{permissions})
 res.json({id:user._id,permissions:user.permissions})
}catch(e){next(e)}})
router.patch('/roles/:id/status',requirePermission('staff.manage'),async(req,res,next)=>{try{
 if(typeof req.body.isActive!=='boolean')return res.status(400).json({message:'Account status must be active or suspended'})
 const user=await User.findOneAndUpdate({_id:req.params.id,role:{$in:STAFF_ROLES}},{$set:{isActive:req.body.isActive}},{new:true}).select('name email role isActive')
 if(!user)return res.status(404).json({message:'Staff member not found'})
 await recordAdminActivity(req,'staff.status.updated','user',user._id,{isActive:user.isActive})
 res.json(user)
}catch(e){next(e)}})
router.get('/settings',requirePermission('settings.read'),async(req,res,next)=>{try{res.json(await Setting.find().lean())}catch(e){next(e)}})
router.patch('/settings',requirePermission('settings.manage'),async(req,res,next)=>{try{const allowed=['homepageLayout','homepageBanners','shopBanners','navigationMenu','storeLogo','footerLogo','faviconLogo','appLogo','storeName','tagline','supportEmail','supportPhone','whatsappNumber','storeAddress','deliveryCharge','insideDhakaDeliveryCharge','outsideDhakaDeliveryCharge','freeShippingThreshold','storeNotice','defaultLanguage','announcementEnabled','maintenanceMode','returnPolicy','returnWindowDays','shippingPolicy','aboutText','facebookUrl','instagramUrl','youtubeUrl','tiktokUrl','advancePaymentEnabled','bkashNumber','bkashAccountName','bkashInstructions','nagadNumber','nagadAccountName','nagadInstructions','homepageSeoTitle','homepageSeoDescription','homepageSeoKeywords','seoDefaultTitle','seoDefaultDescription','seoOgImage','seoIndexingEnabled','announcementShowPhone','announcementSocials'];const numeric=['deliveryCharge','insideDhakaDeliveryCharge','outsideDhakaDeliveryCharge','freeShippingThreshold','returnWindowDays'],boolean=['announcementEnabled','announcementShowPhone','maintenanceMode','advancePaymentEnabled','seoIndexingEnabled'];const out=[];for(const key of allowed){if(req.body[key]!==undefined){if(key==='returnWindowDays'&&req.user.role!=='super_admin')return res.status(403).json({message:'Only the Super Admin can change the customer return window.'});let value=req.body[key];if(key==='homepageLayout'){if(!value||typeof value!=='object'||Array.isArray(value))return res.status(400).json({message:'Homepage layout must be an object'});const validIds=['hero','benefits','categories','collection','promo'];const sections=Array.isArray(value.sections)?value.sections.filter(x=>validIds.includes(x.id)).slice(0,5):[];const defaults={categories:{eyebrow:'HANDPICKED FOR YOU',title:'পছন্দের ক্যাটাগরি',categoryIds:[]},collection:{eyebrow:'THE LATEST EDIT',title:'নতুন কালেকশন',description:'আপনার পছন্দের নতুন স্টাইলগুলো দেখে নিন।',productMode:'newest'},benefits:{items:[{title:'Nationwide Delivery',description:'Across Bangladesh'},{title:'Secure Checkout',description:'Trusted payment options'},{title:'Easy Returns',description:'Simple return support'}]},promo:{eyebrow:'YOUR EVERYDAY, ELEVATED',title:'GOOD STYLE.\nGOOD ENERGY.',description:'Find the pieces that feel like you.',buttonText:'SHOP THE EDIT',buttonLink:'/shop'}};const source=value;value={sections:validIds.map((id,index)=>{const item=sections.find(x=>x.id===id);return {id,enabled:item?item.enabled!==false:true,sortOrder:item&&Number.isFinite(Number(item.sortOrder))?Number(item.sortOrder):index}}).sort((a,b)=>a.sortOrder-b.sortOrder),categories:{eyebrow:String(source.categories?.eyebrow??defaults.categories.eyebrow).slice(0,100),title:String(source.categories?.title??defaults.categories.title).slice(0,120),categoryIds:Array.isArray(source.categories?.categoryIds)?[...new Set(source.categories.categoryIds.map(x=>String(x).slice(0,64)).filter(Boolean))].slice(0,8):[]},collection:{eyebrow:String(source.collection?.eyebrow??defaults.collection.eyebrow).slice(0,100),title:String(source.collection?.title??defaults.collection.title).slice(0,120),description:String(source.collection?.description??defaults.collection.description).slice(0,300),productMode:['newest','featured','best-seller'].includes(source.collection?.productMode)?source.collection.productMode:'newest'},benefits:{items:(Array.isArray(source.benefits?.items)?source.benefits.items:defaults.benefits.items).slice(0,3).map((item,index)=>({title:String(item.title||'').slice(0,80),description:String(item.description||'').slice(0,140)}))},promo:{eyebrow:String(source.promo?.eyebrow??defaults.promo.eyebrow).slice(0,100),title:String(source.promo?.title??defaults.promo.title).slice(0,180),description:String(source.promo?.description??defaults.promo.description).slice(0,300),buttonText:String(source.promo?.buttonText??defaults.promo.buttonText).slice(0,40),buttonLink:String(source.promo?.buttonLink??'/shop').slice(0,300)}}}else if(key==='shopBanners'){if(!Array.isArray(value)||value.length>3)return res.status(400).json({message:'Shop banners must be a list of up to 3 items'});value=value.map((item,index)=>{const image=String(item.image||'');if(image.length>1200000||(image&&!image.startsWith('data:image/webp;base64,')))throw Object.assign(new Error('Shop banner images must be compressed WebP files under 1.2 MB'),{status:400});return {title:String(item.title||'').slice(0,160),description:String(item.description||'').slice(0,240),buttonLink:String(item.buttonLink||'/shop').slice(0,300),image,enabled:item.enabled!==false,sortOrder:index}})}else if(key==='homepageBanners'){if(!Array.isArray(value)||value.length>4)return res.status(400).json({message:'Homepage banners must be a list of up to 4 items'});value=value.map((item,index)=>{const image=String(item.image||'');if(image.length>1200000||(image&&!/^data:image\/webp;base64,[A-Za-z0-9+/=]+$/.test(image)))throw Object.assign(new Error('Banner images must be compressed WebP files under 1.2 MB'),{status:400});return {eyebrow:String(item.eyebrow||'').slice(0,100),title:String(item.title||'').slice(0,160),description:String(item.description||'').slice(0,300),buttonText:String(item.buttonText||'').slice(0,40),buttonLink:String(item.buttonLink||'/shop').slice(0,300),image,enabled:item.enabled!==false,sortOrder:index}})}else if(key==='navigationMenu'){if(!Array.isArray(value))return res.status(400).json({message:'Navigation menu must be a list'});value=value.slice(0,80).map((item,index)=>({categoryId:String(item.categoryId||'').slice(0,64),label:String(item.label||'').trim().slice(0,60),href:String(item.href||'').trim().slice(0,300),parentId:String(item.parentId||'').slice(0,64),icon:String(item.icon||'tag').slice(0,32),enabled:item.enabled!==false,sortOrder:Number.isFinite(Number(item.sortOrder))?Number(item.sortOrder):index})).filter(item=>item.categoryId&&item.label&&(!item.href||(item.href.startsWith('/')&&!item.href.startsWith('//'))))}else if(['storeLogo','footerLogo','faviconLogo','appLogo'].includes(key)){value=String(value||'');if(value.length>1200000|| (value&&!/^data:image\/webp;base64,[A-Za-z0-9+/=]+$/.test(value)))return res.status(400).json({message:'Brand images must be compressed WebP files under 1.2 MB'})}else if(key==='announcementSocials'){if(!Array.isArray(value))return res.status(400).json({message:'Announcement social links must be a list'});value=[...new Set(value.filter(x=>['facebook','instagram','youtube','tiktok'].includes(String(x))))]}else if(numeric.includes(key)){value=Number(value);if(!Number.isFinite(value)||value<0||(key==='returnWindowDays'&&(!Number.isInteger(value)||value<1||value>30)))return res.status(400).json({message:key==='returnWindowDays'?'Return window must be a whole number from 1 to 30 days.':key+' must be a valid non-negative amount'})}else if(boolean.includes(key)){value=Boolean(value)}else{const limits={homepageSeoTitle:70,homepageSeoDescription:180,homepageSeoKeywords:300,seoDefaultTitle:70,seoDefaultDescription:180,seoOgImage:500};value=String(value).trim().slice(0,limits[key]|| (key==='returnPolicy'||key==='shippingPolicy'||key==='aboutText'?5000:500));if(key==='seoOgImage'&&value&&!/^https:\/\//i.test(value))return res.status(400).json({message:'Social share image must use a public HTTPS URL.'})}out.push(Setting.findOneAndUpdate({key},{$set:{value}},{upsert:true,new:true,setDefaultsOnInsert:true}))}}res.json(await Promise.all(out));await recordAdminActivity(req,'settings.updated','store_settings','',{keys:Object.keys(req.body||{}).filter(key=>allowed.includes(key))})}catch(e){next(e)}})
router.get('/returns',requirePermission('returns.read'),async(req,res,next)=>{try{
 const orders=await Order.find({$or:[{status:{$in:['partially_returned','returned']}},{'returnRequests.0':{$exists:true}}]}).populate('customer','name email phone').sort({updatedAt:-1}).limit(300).lean()
 res.json(orders.map(order=>({...order,returnRefundableAmount:getReturnRefundableAmount(order)})))
}catch(e){next(e)}})
router.patch('/returns/:id/request',requirePermission('returns.manage'),async(req,res,next)=>{let session;try{
 const orderId=String(req.params.id||''),requestId=String(req.body?.requestId||'')
 if(!/^[a-f0-9]{24}$/i.test(orderId))return res.status(400).json({message:'Invalid order ID.'})
 if(!/^[a-f0-9]{24}$/i.test(requestId))return res.status(400).json({message:'Invalid return request ID.'})
 const {status,note}=normalizeReturnReview(req.body)
 const now=new Date()
 const filter=buildReturnReviewCompareAndSetFilter(orderId,requestId,status)
 let updated
 if(status==='received'){
  session=await mongoose.startSession()
  await session.withTransaction(async()=>{
   const order=await Order.findOne(filter).session(session)
   if(!order)throw routeError('This return request is no longer approved or the order is no longer eligible. Refresh the return record.',409)
   const request=(order.returnRequests||[]).find(item=>String(item._id)===requestId)
   if(!request||request.status!=='approved')throw routeError('This return request is no longer approved. Refresh the return record.',409)
   const requestItems=Array.isArray(request.items)?request.items:[]
   const restockIndexes=normalizeReturnRestockIndexes(req.body.restockItemIndexes,requestItems)
   for(const index of restockIndexes){
    const returnedItem=requestItems.find(item=>Number(item.orderItemIndex)===index)
    const orderItem=order.items?.[index]
    const productId=orderItem?.product?._id||orderItem?.product
    const quantity=Math.max(0,Number(returnedItem?.quantity)||0)
    if(!productId||!quantity)throw routeError('A selected restock item no longer matches the original order. Refresh the return record.',409)
    const product=await Product.findById(productId).select('variantStocks').session(session)
    if(!product)throw routeError('A selected product no longer exists. Unselect it from restock and receive the item without adding it to available stock.',409)
    const hasVariants=Array.isArray(product.variantStocks)&&product.variantStocks.length>0
    if(hasVariants){
     const variant=product.variantStocks.find(item=>item.size===orderItem.size&&item.color===orderItem.color)
     if(!variant)throw routeError('A selected size/colour variant no longer exists. Unselect it from restock and receive the item without adding it to available stock.',409)
     const result=await Product.updateOne({_id:productId,variantStocks:{$elemMatch:{size:orderItem.size,color:orderItem.color}}},{$inc:{stock:quantity,'variantStocks.$.stock':quantity}},{session})
     if(!result.matchedCount)throw routeError('Inventory changed while receiving this return. Refresh and try again.',409)
    }else{
     const result=await Product.updateOne({_id:productId},{$inc:{stock:quantity}},{session})
     if(!result.matchedCount)throw routeError('Inventory changed while receiving this return. Refresh and try again.',409)
    }
   }
   request.status='received'
   request.reviewedAt=now
   request.reviewedBy=req.user.sub
   request.adminNote=note
   request.restockItemIndexes=restockIndexes
   const progress=calculateReturnProgress(order)
   const nextStatus=progress.allReturned?'returned':'partially_returned'
   order.status=nextStatus
   order.statusHistory=order.statusHistory||[]
   order.statusHistory.push({status:nextStatus,note:'Store received '+progress.returnedQuantity+' of '+progress.orderedQuantity+' ordered item(s).',createdAt:now})
   await order.save({session})
   updated=order
  })
 }else{
  updated=await Order.findOneAndUpdate(filter,buildReturnReviewUpdate({status,note,reviewerId:req.user.sub,now}),{new:true,runValidators:true})
 }
 if(!updated){
  const order=await Order.findById(orderId).select('returnRequests._id').lean()
  if(!order)return res.status(404).json({message:'Order not found.'})
  const requestExists=(order.returnRequests||[]).some(item=>String(item._id)===requestId)
  if(!requestExists)return res.status(404).json({message:'Return request not found.'})
  return res.status(409).json({message:'This return request was updated by another staff member. Refresh the return record before continuing.'})
 }
 await updated.populate('customer','name email phone')
 await recordAdminActivity(req,'order.return_request.'+status,'order',updated._id,{requestId,status,restocked:status==='received'?(updated.returnRequests.find(item=>String(item._id)===requestId)?.restockItemIndexes||[]):[]})
 res.json(updated)
}catch(e){next(e)}finally{if(session)await session.endSession()}})
router.post('/returns/:id/refunds',requirePermission('returns.manage'),async(req,res,next)=>{try{
 const amount=Number(req.body.amount),reference=String(req.body.reference||'').trim(),note=String(req.body.note||'').trim()
 if(!Number.isFinite(amount)||amount<=0)return res.status(400).json({message:'Enter a valid refund amount greater than zero.'})
 if(reference.length<3||reference.length>120)return res.status(400).json({message:'Enter the actual bank or mobile-wallet refund reference (3–120 characters).'})
 if(note.length>500)return res.status(400).json({message:'Refund note must be 500 characters or fewer.'})
 const order=await Order.findById(req.params.id)
 if(!order)return res.status(404).json({message:'Returned order not found.'})
 let refundPlan
 try{refundPlan=calculateRefundPlan(order,amount)}catch(error){return res.status(error.status||400).json({message:error.message})}
 const updated=await Order.findOneAndUpdate(
  buildRefundCompareAndSetFilter(order,reference),
  {$push:{refunds:{amount,reference,note,processedBy:req.user.sub,processedAt:new Date()}},$set:{refundAmount:refundPlan.nextRefundAmount,paymentStatus:refundPlan.paymentStatus}},
  {new:true,runValidators:true}
 )
 if(!updated){
  const latest=await Order.findById(req.params.id).select('status paymentStatus refundAmount').lean()
  if(!latest)return res.status(404).json({message:'Returned order not found.'})
  return res.status(409).json({message:'This order or refund reference was updated by another request. Refresh the return record and try again.'})
 }
 await recordAdminActivity(req,'order.refund.recorded','order',updated._id,{amount,refundAmount:updated.refundAmount,paymentStatus:updated.paymentStatus,reference})
 res.json(updated)
}catch(e){next(e)}})
router.get('/activity-logs',requirePermission('activity.read'),async(req,res,next)=>{
 try {
  const limit=Math.min(100,Math.max(1,Number(req.query.limit)||50))
  const logs=await ActivityLog.find().populate('actor','name email role').sort({createdAt:-1}).limit(limit).lean()
  res.json(logs)
 } catch(e){next(e)}
})
export default router
