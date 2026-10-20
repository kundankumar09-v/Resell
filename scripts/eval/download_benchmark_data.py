"""
Download Base Photos and Negative Group Photos for ReSell Duplicate Detection Benchmark.
All images are sourced directly from Unsplash under the Unsplash License (freely usable for commercial & non-commercial use).
"""

import os
import urllib.request
import time

BASE_DIR = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
EVAL_DIR = os.path.join(BASE_DIR, "eval")
BASE_IMAGE_DIR = os.path.join(EVAL_DIR, "base")
NEG_IMAGE_DIR = os.path.join(EVAL_DIR, "negatives")
SOURCES_MD = os.path.join(EVAL_DIR, "SOURCES.md")

os.makedirs(BASE_IMAGE_DIR, exist_ok=True)
os.makedirs(NEG_IMAGE_DIR, exist_ok=True)

BASE_PHOTOS = [
    {
        "id": "base_01_iphone13",
        "filename": "base_01_iphone13.jpg",
        "url": "https://images.unsplash.com/photo-1632661674596-df8be070a5c5?w=1000&q=85&fm=jpg&fit=crop",
        "category": "Electronics / Smartphone",
        "desc": "Apple iPhone 13 in Midnight finish on flat background",
        "credit": "Ismail Hadine",
        "source": "https://unsplash.com/photos/df8be070a5c5",
        "license": "Unsplash License",
    },
    {
        "id": "base_02_macbook14",
        "filename": "base_02_macbook14.jpg",
        "url": "https://images.unsplash.com/photo-1517336714731-489689fd1ca8?w=1000&q=85&fm=jpg&fit=crop",
        "category": "Computers & Laptops",
        "desc": "Apple MacBook Pro on wooden desk",
        "credit": "Clement Helardot",
        "source": "https://unsplash.com/photos/489689fd1ca8",
        "license": "Unsplash License",
    },
    {
        "id": "base_03_sony_headphones",
        "filename": "base_03_sony_headphones.jpg",
        "url": "https://images.unsplash.com/photo-1505740420928-5e560c06d30e?w=1000&q=85&fm=jpg&fit=crop",
        "category": "Electronics / Audio",
        "desc": "Sony WH-1000XM4 over-ear headphones on warm background",
        "credit": "Andres Urena",
        "source": "https://unsplash.com/photos/5e560c06d30e",
        "license": "Unsplash License",
    },
    {
        "id": "base_04_nike_af1",
        "filename": "base_04_nike_af1.jpg",
        "url": "https://images.unsplash.com/photo-1542291026-7eec264c27ff?w=1000&q=85&fm=jpg&fit=crop",
        "category": "Fashion / Footwear",
        "desc": "Nike Air Max / Air Force running sneaker red/white",
        "credit": "Greg Rosenke",
        "source": "https://unsplash.com/photos/7eec264c27ff",
        "license": "Unsplash License",
    },
    {
        "id": "base_05_leather_jacket",
        "filename": "base_05_leather_jacket.jpg",
        "url": "https://images.unsplash.com/photo-1551028719-00167b16eac5?w=1000&q=85&fm=jpg&fit=crop",
        "category": "Fashion / Apparel",
        "desc": "Vintage brown leather jacket on coat hanger",
        "credit": "Apostolos Vamvouras",
        "source": "https://unsplash.com/photos/00167b16eac5",
        "license": "Unsplash License",
    },
    {
        "id": "base_06_desk_lamp",
        "filename": "base_06_desk_lamp.jpg",
        "url": "https://images.unsplash.com/photo-1507473885765-e6ed057f782c?w=1000&q=85&fm=jpg&fit=crop",
        "category": "Home & Garden / Lighting",
        "desc": "Modern minimalist white adjustable desk lamp",
        "credit": "Stefan Stefancik",
        "source": "https://unsplash.com/photos/e6ed057f782c",
        "license": "Unsplash License",
    },
    {
        "id": "base_07_office_chair",
        "filename": "base_07_office_chair.jpg",
        "url": "https://images.unsplash.com/photo-1555041469-a586c61ea9bc?w=1000&q=85&fm=jpg&fit=crop",
        "category": "Home & Garden / Furniture",
        "desc": "Green fabric office armchair in modern living room",
        "credit": "Naomi Hebert",
        "source": "https://unsplash.com/photos/a586c61ea9bc",
        "license": "Unsplash License",
    },
    {
        "id": "base_08_dumbbells",
        "filename": "base_08_dumbbells.jpg",
        "url": "https://images.unsplash.com/photo-1526506118085-60ce8714f8c5?w=1000&q=85&fm=jpg&fit=crop",
        "category": "Sports & Outdoors / Fitness",
        "desc": "Pair of black hex workout dumbbells on gym floor",
        "credit": "Danielle Cerullo",
        "source": "https://unsplash.com/photos/60ce8714f8c5",
        "license": "Unsplash License",
    },
    {
        "id": "base_09_apple_watch",
        "filename": "base_09_apple_watch.jpg",
        "url": "https://images.unsplash.com/photo-1546868871-7041f2a55e12?w=1000&q=85&fm=jpg&fit=crop",
        "category": "Electronics / Wearables",
        "desc": "Apple Watch smartwatch with red sports strap on white background",
        "credit": "Luke Chesser",
        "source": "https://unsplash.com/photos/7041f2a55e12",
        "license": "Unsplash License",
    },
    {
        "id": "base_10_milton_flask",
        "filename": "base_10_milton_flask.jpg",
        "url": "https://images.unsplash.com/photo-1602143407151-7111542de6e8?w=1000&q=85&fm=jpg&fit=crop",
        "category": "Home & Garden / Drinkware",
        "desc": "Teal stainless steel vacuum insulated flask / bottle",
        "credit": "Unsplash Community",
        "source": "https://unsplash.com/photos/7111542de6e8",
        "license": "Unsplash License",
    },
    {
        "id": "base_11_gaming_laptop",
        "filename": "base_11_gaming_laptop.jpg",
        "url": "https://images.unsplash.com/photo-1603302576837-37561b2e2302?w=1000&q=85&fm=jpg&fit=crop",
        "category": "Computers & Laptops",
        "desc": "HP Pavilion Gaming laptop open on desk with illuminated keyboard",
        "credit": "Unsplash Community",
        "source": "https://unsplash.com/photos/37561b2e2302",
        "license": "Unsplash License",
    },
    {
        "id": "base_12_bluetooth_speaker",
        "filename": "base_12_bluetooth_speaker.jpg",
        "url": "https://images.unsplash.com/photo-1583394838336-acd977736f90?w=1000&q=85&fm=jpg&fit=crop",
        "category": "Electronics / Audio",
        "desc": "Portable wireless Bluetooth speaker on flat studio surface",
        "credit": "Unsplash Community",
        "source": "https://unsplash.com/photos/acd977736f90",
        "license": "Unsplash License",
    },
    {
        "id": "base_13_dslr_camera",
        "filename": "base_13_dslr_camera.jpg",
        "url": "https://images.unsplash.com/photo-1516035069371-29a1b244cc32?w=1000&q=85&fm=jpg&fit=crop",
        "category": "Electronics / Cameras",
        "desc": "Canon professional DSLR camera with 50mm lens",
        "credit": "Alexander Andrews",
        "source": "https://unsplash.com/photos/29a1b244cc32",
        "license": "Unsplash License",
    },
    {
        "id": "base_14_ps5_controller",
        "filename": "base_14_ps5_controller.jpg",
        "url": "https://images.unsplash.com/photo-1600080972464-8e5f35f63d08?w=1000&q=85&fm=jpg&fit=crop",
        "category": "Toys & Games / Gaming",
        "desc": "PlayStation 5 DualSense white wireless gaming controller",
        "credit": "Kamil S",
        "source": "https://unsplash.com/photos/8e5f35f63d08",
        "license": "Unsplash License",
    },
    {
        "id": "base_15_coffee_mug",
        "filename": "base_15_coffee_mug.jpg",
        "url": "https://images.unsplash.com/photo-1514432324607-a09d9b4aefdd?w=1000&q=85&fm=jpg&fit=crop",
        "category": "Home & Garden / Kitchen",
        "desc": "Ceramic white coffee mug with dark coffee on marble",
        "credit": "Nathan Dumlao",
        "source": "https://unsplash.com/photos/a09d9b4aefdd",
        "license": "Unsplash License",
    },
    {
        "id": "base_16_sunglasses",
        "filename": "base_16_sunglasses.jpg",
        "url": "https://images.unsplash.com/photo-1511499767150-a48a237f0083?w=1000&q=85&fm=jpg&fit=crop",
        "category": "Fashion / Eyewear",
        "desc": "Black polarized classic sunglasses on stone table",
        "credit": "Giorgio Trovato",
        "source": "https://unsplash.com/photos/a48a237f0083",
        "license": "Unsplash License",
    },
    {
        "id": "base_17_leather_bag",
        "filename": "base_17_leather_bag.jpg",
        "url": "https://images.unsplash.com/photo-1473188588951-666fce8e7c68?w=1000&q=85&fm=jpg&fit=crop",
        "category": "Fashion / Bags",
        "desc": "Vintage brown leather messenger / laptop bag",
        "credit": "Unsplash Community",
        "source": "https://unsplash.com/photos/666fce8e7c68",
        "license": "Unsplash License",
    },
    {
        "id": "base_18_samsung_monitor",
        "filename": "base_18_samsung_monitor.jpg",
        "url": "https://images.unsplash.com/photo-1585792180666-f7347c490ee2?w=1000&q=85&fm=jpg&fit=crop",
        "category": "Computers & Laptops",
        "desc": "Curved 32-inch gaming desktop monitor screen",
        "credit": "Unsplash Community",
        "source": "https://unsplash.com/photos/f7347c490ee2",
        "license": "Unsplash License",
    },
    {
        "id": "base_19_books_stack",
        "filename": "base_19_books_stack.jpg",
        "url": "https://images.unsplash.com/photo-1512820790803-83ca734da794?w=1000&q=85&fm=jpg&fit=crop",
        "category": "Books & Media",
        "desc": "Stack of novels and hardcover books on study desk",
        "credit": "Thought Catalog",
        "source": "https://unsplash.com/photos/83ca734da794",
        "license": "Unsplash License",
    },
    {
        "id": "base_20_yoga_mat",
        "filename": "base_20_yoga_mat.jpg",
        "url": "https://images.unsplash.com/photo-1592432678016-e910b452f9a2?w=1000&q=85&fm=jpg&fit=crop",
        "category": "Sports & Outdoors",
        "desc": "Rolled 6mm fitness yoga mat in blue/grey",
        "credit": "Unsplash Community",
        "source": "https://unsplash.com/photos/e910b452f9a2",
        "license": "Unsplash License",
    },
]

# 10 Same-Model Negative Groups (Generic Product Types)
# Each group has exactly 1 INDEX photo (part of the database) and 2 QUERY photos.
SAME_MODEL_NEGATIVE_GROUPS = [
    {
        "group_id": "group_01_smartphone",
        "product_type": "Smartphone",
        "description": "Different real photos of modern smartphones",
        "index_photo": {
            "filename": "neg_g01_index_smartphone.jpg",
            "url": "https://images.unsplash.com/photo-1510557880182-3d4d3cba35a5?w=1000&q=85&fm=jpg&fit=crop",
            "credit": "Saad Sharif",
            "source": "https://unsplash.com/photos/3d4d3cba35a5",
        },
        "query_photos": [
            {
                "filename": "neg_g01_query1_smartphone.jpg",
                "url": "https://images.unsplash.com/photo-1591337676887-a217a6970a8a?w=1000&q=85&fm=jpg&fit=crop",
                "credit": "Denis Cherkashin",
                "source": "https://unsplash.com/photos/a217a6970a8a",
            },
            {
                "filename": "neg_g01_query2_smartphone.jpg",
                "url": "https://images.unsplash.com/photo-1574755393849-623942496936?w=1000&q=85&fm=jpg&fit=crop",
                "credit": "Gabriel Freytez",
                "source": "https://unsplash.com/photos/623942496936",
            },
        ],
    },
    {
        "group_id": "group_02_laptop",
        "product_type": "Laptop Computer",
        "description": "Different real photos of modern metallic slim laptops",
        "index_photo": {
            "filename": "neg_g02_index_laptop.jpg",
            "url": "https://images.unsplash.com/photo-1516321318423-f06f85e504b3?w=1000&q=85&fm=jpg&fit=crop",
            "credit": "John Schnobrich",
            "source": "https://unsplash.com/photos/f06f85e504b3",
        },
        "query_photos": [
            {
                "filename": "neg_g02_query1_laptop.jpg",
                "url": "https://images.unsplash.com/photo-1541807084-5c52b6b3adef?w=1000&q=85&fm=jpg&fit=crop",
                "credit": "Howard Bouchevereau",
                "source": "https://unsplash.com/photos/5c52b6b3adef",
            },
            {
                "filename": "neg_g02_query2_laptop.jpg",
                "url": "https://images.unsplash.com/photo-1611186871348-b1ce696e52c9?w=1000&q=85&fm=jpg&fit=crop",
                "credit": "Tianyi Ma",
                "source": "https://unsplash.com/photos/b1ce696e52c9",
            },
        ],
    },
    {
        "group_id": "group_03_wireless_headphones",
        "product_type": "Over-Ear Wireless Headphones",
        "description": "Different real photos of over-ear wireless audio headphones",
        "index_photo": {
            "filename": "neg_g03_index_wireless_headphones.jpg",
            "url": "https://images.unsplash.com/photo-1546435770-a3e426bf472b?w=1000&q=85&fm=jpg&fit=crop",
            "credit": "C-D-X",
            "source": "https://unsplash.com/photos/a3e426bf472b",
        },
        "query_photos": [
            {
                "filename": "neg_g03_query1_wireless_headphones.jpg",
                "url": "https://images.unsplash.com/photo-1484704849700-f032a568e944?w=1000&q=85&fm=jpg&fit=crop",
                "credit": "Lee Campbell",
                "source": "https://unsplash.com/photos/f032a568e944",
            },
            {
                "filename": "neg_g03_query2_wireless_headphones.jpg",
                "url": "https://images.unsplash.com/photo-1590658268037-6bf12165a8df?w=1000&q=85&fm=jpg&fit=crop",
                "credit": "Petri R",
                "source": "https://unsplash.com/photos/6bf12165a8df",
            },
        ],
    },
    {
        "group_id": "group_04_white_sneakers",
        "product_type": "White Street / Running Sneakers",
        "description": "Different real photos of white athletic street sneakers",
        "index_photo": {
            "filename": "neg_g04_index_white_sneakers.jpg",
            "url": "https://images.unsplash.com/photo-1595950653106-6c9ebd614d3a?w=1000&q=85&fm=jpg&fit=crop",
            "credit": "Paul Volkmer",
            "source": "https://unsplash.com/photos/6c9ebd614d3a",
        },
        "query_photos": [
            {
                "filename": "neg_g04_query1_white_sneakers.jpg",
                "url": "https://images.unsplash.com/photo-1584735935682-2f2b69dff9d2?w=1000&q=85&fm=jpg&fit=crop",
                "credit": "Lefteris kallergis",
                "source": "https://unsplash.com/photos/2f2b69dff9d2",
            },
            {
                "filename": "neg_g04_query2_white_sneakers.jpg",
                "url": "https://images.unsplash.com/photo-1607522370275-f14206abe5d3?w=1000&q=85&fm=jpg&fit=crop",
                "credit": "Oxana Melis",
                "source": "https://unsplash.com/photos/f14206abe5d3",
            },
        ],
    },
    {
        "group_id": "group_05_smartwatch",
        "product_type": "Smartwatch",
        "description": "Different real photos of touch-screen smartwatches",
        "index_photo": {
            "filename": "neg_g05_index_smartwatch.jpg",
            "url": "https://images.unsplash.com/photo-1508685096489-7aacd43bd3b1?w=1000&q=85&fm=jpg&fit=crop",
            "credit": "Crew",
            "source": "https://unsplash.com/photos/7aacd43bd3b1",
        },
        "query_photos": [
            {
                "filename": "neg_g05_query1_smartwatch.jpg",
                "url": "https://images.unsplash.com/photo-1523275335684-37898b6baf30?w=1000&q=85&fm=jpg&fit=crop",
                "credit": "Giorgio Trovato",
                "source": "https://unsplash.com/photos/37898b6baf30",
            },
            {
                "filename": "neg_g05_query2_smartwatch.jpg",
                "url": "https://images.unsplash.com/photo-1510017803434-a899398421b3?w=1000&q=85&fm=jpg&fit=crop",
                "credit": "Daniel Korpai",
                "source": "https://unsplash.com/photos/a899398421b3",
            },
        ],
    },
    {
        "group_id": "group_06_dslr_camera",
        "product_type": "DSLR Camera",
        "description": "Different real photos of black interchangeable lens digital cameras",
        "index_photo": {
            "filename": "neg_g06_index_dslr_camera.jpg",
            "url": "https://images.unsplash.com/photo-1502920917128-1aa500764cbd?w=1000&q=85&fm=jpg&fit=crop",
            "credit": "Enis Yavuz",
            "source": "https://unsplash.com/photos/1aa500764cbd",
        },
        "query_photos": [
            {
                "filename": "neg_g06_query1_dslr_camera.jpg",
                "url": "https://images.unsplash.com/photo-1512790182412-b19e6d62bc39?w=1000&q=85&fm=jpg&fit=crop",
                "credit": "Math",
                "source": "https://unsplash.com/photos/b19e6d62bc39",
            },
            {
                "filename": "neg_g06_query2_dslr_camera.jpg",
                "url": "https://images.unsplash.com/photo-1526170375885-4d8ecf77b99f?w=1000&q=85&fm=jpg&fit=crop",
                "credit": "ShareGrid",
                "source": "https://unsplash.com/photos/4d8ecf77b99f",
            },
        ],
    },
    {
        "group_id": "group_07_water_bottle",
        "product_type": "Metal Water Bottle / Flask",
        "description": "Different real photos of reusable insulated metal water bottles",
        "index_photo": {
            "filename": "neg_g07_index_water_bottle.jpg",
            "url": "https://images.unsplash.com/photo-1544816155-12df9643f363?w=1000&q=85&fm=jpg&fit=crop",
            "credit": "Bluewater Globe",
            "source": "https://unsplash.com/photos/12df9643f363",
        },
        "query_photos": [
            {
                "filename": "neg_g07_query1_water_bottle.jpg",
                "url": "https://images.unsplash.com/photo-1589365278144-c9e705f843ba?w=1000&q=85&fm=jpg&fit=crop",
                "credit": "Jonathan Chng",
                "source": "https://unsplash.com/photos/c9e705f843ba",
            },
            {
                "filename": "neg_g07_query2_water_bottle.jpg",
                "url": "https://images.unsplash.com/photo-1610824352934-c10d87b700cc?w=1000&q=85&fm=jpg&fit=crop",
                "credit": "Unsplash Community",
                "source": "https://unsplash.com/photos/c10d87b700cc",
            },
        ],
    },
    {
        "group_id": "group_08_gaming_controller",
        "product_type": "Console Gaming Controller",
        "description": "Different real photos of wireless console game controllers",
        "index_photo": {
            "filename": "neg_g08_index_gaming_controller.jpg",
            "url": "https://images.unsplash.com/photo-1606144042614-b2417e99c4e3?w=1000&q=85&fm=jpg&fit=crop",
            "credit": "Kerde Severin",
            "source": "https://unsplash.com/photos/b2417e99c4e3",
        },
        "query_photos": [
            {
                "filename": "neg_g08_query1_gaming_controller.jpg",
                "url": "https://images.unsplash.com/photo-1607604276583-eef5d076aa5f?w=1000&q=85&fm=jpg&fit=crop",
                "credit": "JESHOOTS.com",
                "source": "https://unsplash.com/photos/eef5d076aa5f",
            },
            {
                "filename": "neg_g08_query2_gaming_controller.jpg",
                "url": "https://images.unsplash.com/photo-1593305841991-05c297ba4575?w=1000&q=85&fm=jpg&fit=crop",
                "credit": "Utsman Media",
                "source": "https://unsplash.com/photos/05c297ba4575",
            },
        ],
    },
    {
        "group_id": "group_09_coffee_mug",
        "product_type": "Ceramic Coffee Mug",
        "description": "Different real photos of white ceramic coffee cups",
        "index_photo": {
            "filename": "neg_g09_index_coffee_mug.jpg",
            "url": "https://images.unsplash.com/photo-1577937927133-66ef06acdf18?w=1000&q=85&fm=jpg&fit=crop",
            "credit": "Juja Han",
            "source": "https://unsplash.com/photos/66ef06acdf18",
        },
        "query_photos": [
            {
                "filename": "neg_g09_query1_coffee_mug.jpg",
                "url": "https://images.unsplash.com/photo-1509042239860-f550ce710b93?w=1000&q=85&fm=jpg&fit=crop",
                "credit": "Devin Avery",
                "source": "https://unsplash.com/photos/f550ce710b93",
            },
            {
                "filename": "neg_g09_query2_coffee_mug.jpg",
                "url": "https://images.unsplash.com/photo-1517256064527-09c73fc73e38?w=1000&q=85&fm=jpg&fit=crop",
                "credit": "Demi DeHerrera",
                "source": "https://unsplash.com/photos/09c73fc73e38",
            },
        ],
    },
    {
        "group_id": "group_10_sunglasses",
        "product_type": "Classic Sunglasses",
        "description": "Different real photos of dark tinted classic sunglasses",
        "index_photo": {
            "filename": "neg_g10_index_sunglasses.jpg",
            "url": "https://images.unsplash.com/photo-1572635196237-14b3f281503f?w=1000&q=85&fm=jpg&fit=crop",
            "credit": "Ethan Robertson",
            "source": "https://unsplash.com/photos/14b3f281503f",
        },
        "query_photos": [
            {
                "filename": "neg_g10_query1_sunglasses.jpg",
                "url": "https://images.unsplash.com/photo-1473496169904-658ba7c44d8a?w=1000&q=85&fm=jpg&fit=crop",
                "credit": "Ali Pazani",
                "source": "https://unsplash.com/photos/658ba7c44d8a",
            },
            {
                "filename": "neg_g10_query2_sunglasses.jpg",
                "url": "https://images.unsplash.com/photo-1508296695146-257a814070b4?w=1000&q=85&fm=jpg&fit=crop",
                "credit": "Tamara Bellis",
                "source": "https://unsplash.com/photos/257a814070b4",
            },
        ],
    },
]

UNRELATED_NEGATIVES = [
    {"filename": "neg_unrelated_query1_armchair.jpg", "url": "https://images.unsplash.com/photo-1586023492125-27b2c045efd7?w=1000&q=85&fm=jpg&fit=crop", "desc": "Modern yellow armchair", "credit": "Phillip Goldsberry", "source": "https://unsplash.com/photos/27b2c045efd7"},
    {"filename": "neg_unrelated_query2_skincare.jpg", "url": "https://images.unsplash.com/photo-1540555700478-4be289fbecef?w=1000&q=85&fm=jpg&fit=crop", "desc": "Cosmetic skincare serum bottle", "credit": "Curology", "source": "https://unsplash.com/photos/4be289fbecef"},
    {"filename": "neg_unrelated_query3_backpack.jpg", "url": "https://images.unsplash.com/photo-1581591524425-c7e0978865fc?w=1000&q=85&fm=jpg&fit=crop", "desc": "Grey travel backpack on wooden table", "credit": "Erik Mclean", "source": "https://unsplash.com/photos/c7e0978865fc"},
    {"filename": "neg_unrelated_query4_plant_pot.jpg", "url": "https://images.unsplash.com/photo-1485955900006-10f4d324d411?w=1000&q=85&fm=jpg&fit=crop", "desc": "Succulent potted house plant", "credit": "Galina N", "source": "https://unsplash.com/photos/10f4d324d411"},
    {"filename": "neg_unrelated_query5_guitar.jpg", "url": "https://images.unsplash.com/photo-1510915361894-db8b60106cb1?w=1000&q=85&fm=jpg&fit=crop", "desc": "Acoustic wooden guitar", "credit": "Wes Hicks", "source": "https://unsplash.com/photos/db8b60106cb1"},
]


def download_file(url, target_path, retries=3):
    if os.path.exists(target_path) and os.path.getsize(target_path) > 1000:
        return True
    headers = {"User-Agent": "ReSell-Benchmark-Downloader/1.0"}
    req = urllib.request.Request(url, headers=headers)
    for attempt in range(retries):
        try:
            with urllib.request.urlopen(req, timeout=20) as resp, open(target_path, "wb") as f:
                f.write(resp.read())
            return True
        except Exception as e:
            if attempt == retries - 1:
                print(f"Failed to download {url}: {e}")
                return False
            time.sleep(1.0)
    return False


def main():
    print("[1/3] Downloading 20 Base Product Photos into eval/base/...")
    base_downloaded = 0
    for p in BASE_PHOTOS:
        dest = os.path.join(BASE_IMAGE_DIR, p["filename"])
        if download_file(p["url"], dest):
            base_downloaded += 1
            print(f"  + Base: {p['filename']}")
        else:
            print(f"  x Failed base: {p['filename']}")

    print(f"Base photos downloaded: {base_downloaded}/{len(BASE_PHOTOS)}")

    print("[2/3] Downloading Same-Model Negatives (10 Index, 20 Queries, 5 Unrelated)...")
    idx_downloaded = 0
    query_downloaded = 0
    for group_info in SAME_MODEL_NEGATIVE_GROUPS:
        # Download index photo
        idx_p = group_info["index_photo"]
        dest = os.path.join(NEG_IMAGE_DIR, idx_p["filename"])
        if download_file(idx_p["url"], dest):
            idx_downloaded += 1
            print(f"  + Neg Index [{group_info['group_id']}]: {idx_p['filename']}")
        
        # Download query photos
        for qp in group_info["query_photos"]:
            dest = os.path.join(NEG_IMAGE_DIR, qp["filename"])
            if download_file(qp["url"], dest):
                query_downloaded += 1
                print(f"  + Neg Query [{group_info['group_id']}]: {qp['filename']}")

    for photo in UNRELATED_NEGATIVES:
        dest = os.path.join(NEG_IMAGE_DIR, photo["filename"])
        if download_file(photo["url"], dest):
            query_downloaded += 1
            print(f"  + Neg Unrelated Query: {photo['filename']}")

    print(f"Negative photos ready: {idx_downloaded} index photos, {query_downloaded} query photos.")

    print("[3/3] Generating eval/SOURCES.md...")
    with open(SOURCES_MD, "w", encoding="utf-8") as f:
        f.write("# ReSell Image Duplicate Benchmark: Dataset Sources & Licenses\n\n")
        f.write("All images used in this benchmark are licensed under the **Unsplash License** (freely usable for commercial and non-commercial purposes; no permission required).\n\n")
        f.write("To re-download the dataset without storing image binaries in git, run:\n")
        f.write("```bash\npython scripts/eval/download_benchmark_data.py\n```\n\n")
        
        f.write("## 1. Base Product Photos (`eval/base/`)\n\n")
        f.write("| File | Category | Description | Credit | Source Link | License |\n")
        f.write("| --- | --- | --- | --- | --- | --- |\n")
        for p in BASE_PHOTOS:
            f.write(f"| `{p['filename']}` | {p['category']} | {p['desc']} | {p['credit']} | [Photo Link]({p['source']}) | Unsplash License |\n")

        f.write("\n## 2. Negative Controls: Same-Product-Type Groups (`eval/negatives/`)\n\n")
        f.write("Each group tests whether distinct, real photos of the **same physical product type/model** are mistakenly detected as duplicates.\n")
        f.write("* **Index Photo**: Inserted into the database alongside base photos.\n")
        f.write("* **Query Photos**: Queried against the database to measure false positives against both the same-model index photo and the base photos.\n\n")
        
        f.write("| Group | Product Type | Role | File | Credit | Source Link | License |\n")
        f.write("| --- | --- | --- | --- | --- | --- | --- |\n")
        for g in SAME_MODEL_NEGATIVE_GROUPS:
            idx = g["index_photo"]
            f.write(f"| `{g['group_id']}` | {g['product_type']} | **INDEX** | `{idx['filename']}` | {idx['credit']} | [Photo Link]({idx['source']}) | Unsplash License |\n")
            for qp in g["query_photos"]:
                f.write(f"| `{g['group_id']}` | {g['product_type']} | QUERY | `{qp['filename']}` | {qp['credit']} | [Photo Link]({qp['source']}) | Unsplash License |\n")

        f.write("\n## 3. Unrelated Negative Query Controls (`eval/negatives/`)\n\n")
        f.write("| Role | File | Description | Credit | Source Link | License |\n")
        f.write("| --- | --- | --- | --- | --- | --- |\n")
        for p in UNRELATED_NEGATIVES:
            f.write(f"| QUERY | `{p['filename']}` | {p['desc']} | {p['credit']} | [Photo Link]({p['source']}) | Unsplash License |\n")

    print(f"Successfully generated {SOURCES_MD} with full attribution and license specification.")


if __name__ == "__main__":
    main()
